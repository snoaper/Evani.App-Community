import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { AgentRun } from '../shared/types'
import { keepFinalReport } from '../shared/finalReport'
import type { SubmittedRequest } from '../shared/submittedRequest'
import type { AskRequest } from '../shared/askUser'
import { awayPickedRecommended } from '../shared/away'
import type { QQInputs } from '../shared/qqLoop'
import { qqSetCap, qqRoundsOf, qqReopenAtCap } from '../shared/qqLoop'
import { qqReviewsOf } from '../shared/qqReviewKinds'
import { childProgress, countedThreads, deliveryConfirmedFor, historyKeptFrom, missingWorkers, promptGroups, promptKey, replacedThreads, type PromptGroup } from '../shared/promptGroups'
import { ladderOf } from '../shared/threadRecovery'
import { topicGroups } from '../shared/threadTopics'
import { briefSummary } from '../shared/promptSmartTitle'
import type { SentMessageView } from '../shared/sentMessageEdits'
import { unmetTicks } from '../shared/doneCheck'
import { unmetBeyondLine } from '../shared/mergeLine'
import { isResearchFile } from '../shared/researchDelivered'
import { RESEARCHER } from '../shared/research'
import { MISSING_FILES_SINCE, PARENT_QQ_NOTHING_CHANGED, notKeptByGit, conceptAnswerKind, conceptCardApproval, guideSkipsConceptQuestions, type ConceptCardFacts, type PromptQQAuto, type QQFixSent, type PromptStageArtifact, type PromptStageDecision, type PromptStageWork } from '../shared/promptStages'
import { QQ_AUTO_GRACE_MS, QQ_AUTO_RECENT_MS, QQ_AUTO_TRIES, isReviewStep, qqPlanOf } from '../shared/qqAuto'
import type { SentRecord } from './sentMessageEditsCore'
import { createPromptStageController, reviewedSince } from './promptStagesCore'
import type { JournalEntry } from './workJournalCore'
import { reviewHeldBy } from './qqAutoReviewCore'
import { holderRuns } from './carriedOnRouteCore'
import { handoverVerdict } from '../shared/handoverDelivery'
import { carriedOnWords } from '../shared/carriedOn'
import { qqFixOwner, qqFixTargets, qqLiveHolders, qqOrphaned, qqRefundRound, qqWorkHolder, type FixRun } from './qqFixRouteCore'
import { jobStopOf, type JobStop, type JobStopBy } from '../shared/jobStop'

// A line of a worker's own report about the review itself, not about its work.
const REVIEW_LINE = /\breview\b|\bqq ?(?:loop)?\b/i
// How Evani.App's own put-together hand-in (autoIntegrate) begins: also how one saved before its `auto` mark is told apart.
const AUTO_INTEGRATED = 'Every task of this prompt has finished; Evani.App started the shared review itself'
import { checkIdentity, localCheckRefusal, scratchIn, standingChecks } from './doneGateCore'

export interface PromptRuntimeDeps {
  records(): SentRecord[]
  runs(projectId: string): AgentRun[]
  // The project's saved mark of how far back its runs are whole (ProjectActivity.historyFrom). Optional.
  historyFrom?(projectId: string): number | undefined
  pending(request: SubmittedRequest): number
  folder(projectId: string): string
  persist(): void
  changed(projectId: string): void
  digest(projectId: string, file: string): PromptStageArtifact
  // The same fingerprint for a read-only list of views (the sent-message list): the last one verified, with no disk
  // read on the main thread; a file that changed since is verified off it and the list is built again
  // (promptStageFiles.ts promptArtifactForView; PC freezes, 2026-11-18). Optional: without it, digest.
  viewDigest?(projectId: string, file: string): PromptStageArtifact
  // A file in one of the project's git worktrees, there now or removed since: the same file in the project folder (its
  // merged copy; promptStageFiles.ts worktreeFileHome). Undefined for the project folder's own files and any other path.
  // Optional: without it a file that can't be read is just left out, as before.
  home?(projectId: string, file: string): string | undefined
  // Such a file that is really gone: its work folder isn't on disk any more and its merged copy isn't in the project
  // folder (promptStageFiles.ts worktreeFileLost). A failed read of one whose folder is still there, or whose copy is in
  // the project folder, is a passing hiccup (a remembered answer out of date for a moment), not lost work. Optional:
  // without it every unreadable worktree file with a home counts, as before.
  lost?(projectId: string, file: string): boolean
  // Whether a finished task's work is proven merged into the project's branch: true (its merge line record, or a commit
  // its report names that is in the branch), false (not proven) or undefined (still being looked up off the main
  // thread; d.changed follows the answer). Optional (promptStageMerged.ts in the app).
  merged?(projectId: string, run: AgentRun, report: string): boolean | undefined
  checks(projectId: string, workerId: string, files: string[]): QQInputs['checks']
  // The project's edit journal (workJournalCore.ts): who wrote which file, and its content hash before
  // and after each write. Without it every change to a file counts for every request that touched it.
  writes?(projectId: string): readonly JournalEntry[]
  // The owner's safety guide for this project (src/main/safety.ts safetyGuideFor): its standing rule not
  // to be asked about concepts approves a request's concept stage (guideSkipsConceptQuestions).
  safetyGuide?(projectId: string): string
}

// A file's fingerprint without the writes other requests' workers made to it after `since`: walking
// back from the newest, each write by another request's worker that left the file exactly as it is
// gives way to how the file was before it. It stops at a write by this request's own workers (or by
// anyone it can't tell apart: an orchestrator, a helper it doesn't know), and at a change the journal
// didn't see (a command, an editor): those count. So a passed review stays passed when other work
// edits a file it shares, and goes out of date when its own work (or an unknown hand) changes it.
// `writes`: this file's journal entries after `since`, oldest first.
export function withoutOthers(digest: string, writes: readonly JournalEntry[], other: (agentId: string) => boolean): string {
  let now = digest
  for (let i = writes.length - 1; i >= 0; i--) {
    const w = writes[i]
    if (w.post === undefined || (w.post ?? '') !== now) break
    if (!other(w.agentId) || (w.pre === null && w.noBackup)) break
    now = w.pre ?? ''
  }
  return now
}
// Remembered (a path's key never changes within a run): one view walks the project's journal, thousands of entries,
// and resolved each path afresh every time, a large share of a list build's work and garbage (PC freezes, 2026-11-18).
const fileKeys = new Map<string, string>()
const FILE_KEYS_MAX = 100_000
const fileKey = (file: string) => {
  let key = fileKeys.get(file)
  if (key === undefined) {
    const full = path.resolve(file)
    key = process.platform === 'win32' ? full.toLowerCase() : full
    if (fileKeys.size >= FILE_KEYS_MAX) fileKeys.clear()
    fileKeys.set(file, key)
  }
  return key
}

// Files as one entry per real path (a readable copy wins over an unreadable one), sorted by path. Where a removed
// worktree's file is read now (`at`, its merged copy) and a project file that can't be read (`missing`) are kept.
export function canonicalArtifacts(list: PromptStageArtifact[]): PromptStageArtifact[] {
  const byPath = new Map<string, PromptStageArtifact>()
  for (const a of Array.isArray(list) ? list : []) {
    if (!a || typeof a.path !== 'string') continue
    const digest = typeof a.digest === 'string' ? a.digest : ''
    const had = byPath.get(a.path)
    if (!had || (!had.digest && digest)) byPath.set(a.path, { path: a.path, digest, ...(digest && typeof a.at === 'string' && a.at ? { at: a.at } : {}), ...(!digest && a.missing ? { missing: true as const } : {}) })
  }
  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

// gate_recheck: the files whose fingerprint differs between the read before the check ran and the one after (by path),
// in path order. A file that appeared or went changed; a file missing in both (unlisted or without a digest either
// time) did not.
export function recheckMoved(before: readonly PromptStageArtifact[], after: readonly PromptStageArtifact[]): string[] {
  const was = new Map(before.map(a => [a.path, a.digest || ''])), is = new Map(after.map(a => [a.path, a.digest || '']))
  return [...new Set([...was.keys(), ...is.keys()])].filter(f => (was.get(f) ?? '') !== (is.get(f) ?? '')).sort()
}

// The saved prompt's stage record keeps its request's owner in step with the prompt's own origin.
// An orchestrator account move (promptEngineer.ts prepareClaudeAccountMove) rewrote the prompt's
// owner and its submittedRequest but left the copies inside stageConfirmation and promptStages on the
// old account: the stage key (promptKey: project, owner, submission) no longer matched, so every
// lookup threw "Parent stages have not been initialized for this prompt" (request_review refused, the
// sent-message list for the project failed to build; 173 prompts in p-app, 2026-10-23). Only the
// owner of a copy naming this very submission in this very project is changed, and only to the
// prompt's own trusted origin (its submittedRequest, which matches the record's owner). Nothing else
// (history, decisions, review rounds) is touched. Returns true when it changed something.
export function syncStageOwner(s: Pick<SentRecord, 'id' | 'projectId' | 'owner' | 'submittedRequest' | 'stageConfirmation' | 'promptStages'>): boolean {
  const origin = s.submittedRequest
  if (!origin || origin.submissionId !== s.id || origin.projectId !== s.projectId || origin.owner !== s.owner) return false
  let changed = false
  const fix = (r: SubmittedRequest | null | undefined) => {
    if (!r || r.submissionId !== origin.submissionId || r.projectId !== origin.projectId || r.owner === origin.owner) return
    r.owner = origin.owner
    changed = true
  }
  fix(s.stageConfirmation?.request)
  const p = s.promptStages
  if (p) {
    fix(p.request)
    fix(p.confirmation?.request)
    fix(p.research?.decision?.request)
    fix(p.concept?.decision?.request)
    const key = promptKey(origin)
    if (p.qq?.pending && p.qq.pending.key !== key) { p.qq.pending.key = key; changed = true }
  }
  return changed
}

// What one list carries from slice to slice (batch's `carry`).
export interface BatchCarry {
  groups: Map<string, ReturnType<typeof promptGroups>>
  digests: Map<string, PromptStageArtifact>
  homes?: Map<string, string | undefined>
}

// The stage note a helper gets (guidance()). The concept lines are there only when the request has "Concept review: on";
// without it the owner is never asked about a concept (their safety guide: do not ask to work on concepts).
import { stageNoteText } from '../shared/bible/stages' // words: the Evani Bible
export { stageNoteText }

export function createPromptStagesRuntime(d: PromptRuntimeDeps) {
  // The saved records, read once per batch() (a whole list of views): d.records() filters every saved
  // prompt by its project's owner on each call, and a list rebuild asked for it several times per row
  // on every activity change (lag fix, 2026-10-23). Nothing adds or removes records while a list is built.
  let recordsMemo: SentRecord[] | null = null
  const records = (): SentRecord[] => recordsMemo ?? d.records()
  // Within a read-only batch, the memoised records by their id and by their request's id, in their saved order (so
  // the first match is the one a scan finds): every view looked records up several times with a scan of every saved
  // prompt of every project, thousands each time (PC freezes, 2026-11-18). Outside a batch: the plain scan.
  let byIdMemo: Map<string, SentRecord[]> | null = null
  let bySubmissionMemo: Map<string, SentRecord[]> | null = null
  const indexed = (pick: (s: SentRecord) => string | undefined): Map<string, SentRecord[]> => {
    const out = new Map<string, SentRecord[]>()
    for (const s of recordsMemo ?? []) {
      const k = pick(s)
      if (typeof k !== 'string') continue
      const list = out.get(k)
      if (list) list.push(s); else out.set(k, [s])
    }
    return out
  }
  const withId = (id: unknown): readonly SentRecord[] =>
    recordsMemo ? (typeof id === 'string' && (byIdMemo ??= indexed(s => s.id)).get(id)) || [] : records()
  const withSubmission = (id: unknown): readonly SentRecord[] =>
    recordsMemo ? (typeof id === 'string' && (bySubmissionMemo ??= indexed(s => s.submittedRequest?.submissionId)).get(id)) || [] : records()
  // The prompt a stage key names: its submission id first (cheap), then the full key. A JSON key per
  // saved prompt on every lookup made each list rebuild O(records²) (lag fix, 2026-10-23).
  const byKey = (key: string): SentRecord | undefined => {
    let id: unknown
    try { id = JSON.parse(key)[2] } catch { return undefined }
    return withSubmission(id).find(s => !!s.submittedRequest && s.submittedRequest.submissionId === id && promptKey(s.submittedRequest) === key)
  }
  // The cheap id and owner tests first: promptKey per record made every view O(records²).
  const record = (r: SubmittedRequest) => { const key = promptKey(r); return withId(r.submissionId).find(s => s.id === r.submissionId && s.owner === r.owner && !!s.submittedRequest && promptKey(s.submittedRequest) === key) }
  const decisions = new Map<string, PromptStageDecision>()
  const recovered = new Set<string>()
  const guidanceCache = new Map<string, { revision: number; text: string }>()
  const lastSent = new Map<string, string>() // the note each helper last got (guidanceStep)
  let checkReader = d.checks
  // The submission id first: most runs belong to other requests, and promptKey is a JSON.stringify.
  const same = (a: SubmittedRequest | null | undefined, b: SubmittedRequest) => !!a && a.submissionId === b.submissionId && promptKey(a) === promptKey(b)
  // A project's prompt groups, worked out once per batch() (a whole list of views) instead of
  // once per view: nothing changes the runs while a list is built.
  let groupMemo: Map<string, ReturnType<typeof promptGroups>> | null = null
  // A file's fingerprint, read once per read-only batch() (a whole list of views): each view asked for
  // the same files up to three times per task (its files, its delivery's, its checks'), a stat and the
  // permission lookups each time, for every kept task of the project (lag fix, 2026-10-26). One list is
  // one moment: a file read twice within it is read once.
  let digestMemo: Map<string, PromptStageArtifact> | null = null
  // A read-only list is being built: its fingerprints are the last verified ones (d.viewDigest).
  let viewReads = false
  // The project's saved prompts in the shape the Threads list groups with (sentMessageEditsCore.ts
  // view, without its stages): the delivery roster is the very row the card shows, so "1 of 1
  // tasks delivered" and the delivery stage can never disagree about which tasks are in it.
  const submissionsOf = (p: string): SentMessageView[] => records().filter(s => s.projectId === p).map(s => {
    const r = s.submittedRequest, brief = s.brief ?? briefSummary(s.card?.result?.brief)
    const origin = r && r.submissionId === s.id && r.projectId === s.projectId && r.owner === s.owner ? r : undefined
    return { id: s.id, revision: s.revision, state: s.state, eligible: false, revisions: s.revisions,
      ...(origin ? { submittedRequest: origin, replyFinished: !!s.replyFinished, workerIds: [...s.workerIds], ...(s.title ? { title: s.title } : {}), ...(brief ? { brief } : {}), ...(s.sentAt ? { sentAt: s.sentAt } : {}), ...(s.stageConfirmation?.qq?.task.enabled ? { qq: true as const } : {}) } : {}) }
  })
  const groupsOf = (p: string): ReturnType<typeof promptGroups> => {
    const cached = groupMemo?.get(p)
    if (cached) return cached
    const groups = promptGroups(d.runs(p), submissionsOf(p), p, d.folder(p))
    groupMemo?.set(p, groups)
    return groups
  }
  // The card's own delivery rule (promptGroups.ts childProgress), read in the main process: no
  // open card or dependency is known here, and the review ✓ belongs to the parent's own QQ.
  const deliveredByCard = (r: AgentRun, report: string): boolean =>
    childProgress({ ...r, qq: undefined }, { state: () => 'done', paused: run => !!run.paused, waiting: () => false, report: () => report, now: Date.now() }).delivered
  // Plain evidence lines for a child the card rule delivered without the parent's own check
  // fingerprints: its completion check (passed after its last change, or nothing needed one), or a
  // confirmation made for its very end (deliveryConfirmCore.ts / thread_edit delivered).
  const cardChecks = (r: AgentRun): PromptStageWork['children'][number]['checks'] =>
    deliveryConfirmedFor(r) ? [{ command: 'Delivery confirmed', ok: true, output: r.deliveryConfirmed!.why }]
      : r.check?.state === 'none' ? [{ command: 'No executable changes', ok: true, output: 'Worker completion check recorded no executable changes.' }]
      : [{ command: 'Completion check', ok: true, output: 'A check passed after its last change.' }]
  const save = (s: SentRecord) => { d.persist(); d.changed(s.projectId) }
  // One entry per real file, in a fixed order. Two spellings of one file (C:/x/a.ts from the run's
  // edits, C:\x\a.ts from request_review's scope) digest to the same real path: deduplicating the
  // spellings before digesting left that file in twice, unsorted, and the delivery's saved
  // fingerprint never matched the next read of the same files, so the caller stayed "running" and
  // its own review was refused ("Child <id> is running", 2026-10-22).
  function lostFile(p: string, file: string): boolean {
    if (!d.home?.(p, file)) return false
    return d.lost ? d.lost(p, file) : true
  }
  // A task's unreadable files that count as lost work (2026-12-10, "Threads delivery check false alarms"): never a path git
  // doesn't keep (its merged copy's path, relative to the project folder), and none at all for a task that ended before
  // the check existed (MISSING_FILES_SINCE) or whose work is proven merged (a file it changed and the merge then left
  // out or a later change deleted is no lost work). A task that ended without merging and lost its work folder still
  // names them. Still being looked up (merged undefined): named meanwhile, the safe side.
  function keptLost(p: string, r: AgentRun, report: string, lost: string[]): string[] {
    if (!lost.length) return lost
    const folder = d.folder(p)
    const kept = lost.filter(f => { const home = d.home?.(p, f); return !home || !notKeptByGit(path.relative(folder, home)) })
    if (!kept.length) return kept
    if (r.endedAt && r.endedAt < MISSING_FILES_SINCE) return []
    if (r.mergeLine?.state === 'merged') return []
    return r.endedAt && d.merged?.(p, r, report) === true ? [] : kept
  }
  function artifacts(p: string, files: string[]) {
    return canonicalArtifacts([...new Set(files)].map(file => {
      const key = `${p}\0${file}`
      const kept = digestMemo?.get(key)
      if (kept) return { ...kept }
      let a: PromptStageArtifact
      // Unreadable: a file of one of this project's worktrees (its worktree removed, and no merged copy in the project
      // folder) is this request's change that can't be read, named as missing; any other path is just left out.
      // Not one whose read failed only for a moment (its folder still there, or its merged copy in the project folder:
      // d.lost). One git doesn't keep is still named here, for a review to say it can't read it; whether it counts as lost
      // work is the task's (keptLost below).
      try { a = viewReads && d.viewDigest ? d.viewDigest(p, file) : d.digest(p, file) } catch { a = { path: file, digest: '', ...(lostFile(p, file) ? { missing: true as const } : {}) } }
      digestMemo?.set(key, a)
      return { ...a }
    }))
  }
  // Its delivery's saved fingerprint, read the same way (one saved before this fix may list a file twice). By path and
  // bytes only: where a file is read now (its merged copy) is no change to what was delivered.
  const plainDigests = (list: PromptStageArtifact[]): string => JSON.stringify(list.map(a => ({ path: a.path, digest: a.digest })))
  const savedDigests = (json: string): string => { try { return plainDigests(canonicalArtifacts(JSON.parse(json))) } catch { return '' } }
  // This request's files as its own workers left them, for a review that began at `since`: the writes
  // other requests' workers made after it are taken back out (withoutOthers). Identity otherwise.
  function ownEdits(request: SubmittedRequest, group: ReturnType<typeof promptGroups>[number] | undefined, since: number | undefined) {
    const all = since === undefined ? undefined : d.writes?.(request.projectId)
    if (!all?.length) return (list: PromptStageArtifact[]) => list
    const byFile = new Map<string, JournalEntry[]>()
    for (let i = all.length - 1; i >= 0 && all[i].time > since!; i--) {
      const k = fileKey(all[i].file)
      const list = byFile.get(k)
      if (list) list.unshift(all[i]); else byFile.set(k, [all[i]])
    }
    if (!byFile.size) return (list: PromptStageArtifact[]) => list
    const s = record(request)
    // Its listed workers, less any whose run serves another request (promptGroups.ts ownWorkers: a list
    // saved before that rule may hold another request's job started under the same work number).
    const projectRuns = d.runs(request.projectId)
    const serves = new Map(projectRuns.flatMap(r => (r.submittedRequest?.submissionId ? [[r.id, r.submittedRequest.submissionId] as const] : [])))
    const listed = (s?.workerIds ?? []).filter(id => { const to = serves.get(id); return to === undefined || to === request.submissionId })
    const own = new Set([...listed, ...(group?.threads ?? []).flatMap(t => [t.head.id, ...t.segments.map(x => x.id)])])
    const runs = new Set(projectRuns.map(r => r.id))
    // Another request's worker: a task of this project outside this request. An orchestrator or an id
    // that isn't a task here (a helper inside a worker) can't be told apart, so its edits count.
    const other = (id: string) => id !== 'orchestrator' && runs.has(id) && !own.has(id)
    // A file of a removed worktree is read as its merged copy (`at`): the writes to that copy, and to any worktree's copy
    // of the same file (another request's helper wrote it in its own worktree and merged it), are its writes, oldest first.
    // Worked out only when such a file is asked about.
    let byHome: Map<string, JournalEntry[]> | undefined
    const homeWrites = (at: string): JournalEntry[] | undefined => {
      if (!byHome) {
        byHome = new Map()
        for (const list of byFile.values()) for (const w of list) {
          const k = fileKey(d.home?.(request.projectId, w.file) ?? w.file)
          const into = byHome.get(k)
          if (into) into.push(w); else byHome.set(k, [w])
        }
        for (const list of byHome.values()) list.sort((x, y) => x.time - y.time)
      }
      return byHome.get(fileKey(at))
    }
    return (list: PromptStageArtifact[]) => list.map(a => {
      const writes = a.digest ? (a.at ? homeWrites(a.at) : byFile.get(fileKey(a.path))) : undefined
      return writes ? { ...a, digest: withoutOthers(a.digest, writes, other) } : a
    })
  }
  // Research helpers that delivered their report and sit in this request's Threads tab row, though each
  // run is saved under another request (its research helper was filed under the request active when it
  // started: 2026-11-01 "Keep dictation always ready", whose researcher was saved under an earlier request
  // with research off, so its Prior art card was never tied and the row sat under Waiting on "Research:
  // pending" with both its tasks done). The row is the tab's (threadTopics.ts topicGroups: another request's
  // job on the same topic, near in time, joins as a guest). Worked out only while it can matter: research
  // asked for, no card tied, and every task of its own delivered with none of them a research helper.
  function researchShownWith(request: SubmittedRequest, s: SentRecord, group: PromptGroup | undefined, children: PromptStageWork['children']): string[] {
    if (!group || s.stageConfirmation?.research !== 'requested' || s.promptStages?.research) return []
    if (!children.length || children.some(c => c.research) || !children.every(c => c.state === 'delivered')) return []
    let row: PromptGroup | undefined
    try { row = topicGroups(groupsOf(request.projectId), Date.now()).find(g => g.id === group.id && !g.split) } catch { return [] }
    if (!row?.guests?.length) return []
    const guests = new Set(row.guests)
    return row.threads.filter(t => guests.has(t.id)).map(t => t.head)
      .filter(h => h.worker === RESEARCHER && !!h.endedAt && !h.paused && !h.archived && h.end?.kind !== 'stopped' && deliveredByCard(h, s.stageReports?.[h.id] || h.summary || ''))
      .map(h => h.id)
  }
  // The project's runs, as the fix routing reads them (src/main/qqFixRouteCore.ts), with a hand-over's "carried on by"
  // record counted as the carrier's link (carriedOnRouteCore.ts holderRuns): a fix reaches the helper holding the work.
  function fixRuns(r: SubmittedRequest): FixRun[] {
    const runs = d.runs(r.projectId)
    // A row can include other requests. Keep genuine carry-ons by their original task,
    // including older starts without a packet. Never use a conflicting start as a fix target.
    const holders = holderRuns(runs)
    const byId = new Map(holders.map(x => [x.id, x]))
    const own = new Set(runs.filter(x => x.start?.request
      ? x.start.request.submissionId === r.submissionId
      : same(x.submittedRequest, r)).map(x => x.id))
    const ownTasks = new Set(holders.filter(x => own.has(x.id)).map(x => x.taskKey).filter(Boolean))
    const foreign = new Set(runs.filter(x => x.start?.request && !own.has(x.id)).map(x => x.id))
    return holders.filter(x => {
      for (let at: FixRun | undefined = x, depth = 0; at && depth < 50; depth++) {
        if (foreign.has(at.id)) return false
        if (own.has(at.id) || (at.taskKey && ownTasks.has(at.taskKey))) return true
        at = at.continues ? byId.get(at.continues) : undefined
      }
      return false
    })
  }
  // The task that takes the shared review's fixes: one that can make changes, never a read-only scorer or
  // reviewer filed under the same job (2026-11-05, qqFixRouteCore.ts). Undefined: none can.
  function fixOwner(r: SubmittedRequest, exclude?: ReadonlySet<string>): string | undefined {
    return qqFixOwner({ children: work(r).children, runs: fixRuns(r), lead: record(r)?.stageIntegration?.workerId, sameRequest: c => same((c as { request?: SubmittedRequest | null }).request ?? null, r), exclude })
  }
  function work(request: SubmittedRequest, since?: number): PromptStageWork {
    const s = record(request)!
    const group = groupsOf(request.projectId).find(g => g.id === promptKey(request) && !g.split)
    const threads = group ? countedThreads(group) : []
    const mine = ownEdits(request, group, since)
    // Who is missing is the card's own rule (promptGroups.ts missingWorkers), with the same facts: a
    // worker whose run is in the project (filed on another row: its own split or the request it carried
    // on) is accounted for there; one gone from the saved list (it keeps the newest RUNS_KEPT) whose
    // thread a later worker carries on, or a finished request older than all history kept, isn't
    // missing either. A separate roster here held "Child <id> is missing" on finished requests the card
    // counted as delivered, and no confirmation could clear it (2026-10-24).
    const projectRuns = d.runs(request.projectId)
    const missing = group
      ? missingWorkers(group, { elsewhere: id => projectRuns.some(r => r.id === id), continued: id => projectRuns.some(r => r.continues === id), historyFrom: historyKeptFrom(projectRuns, d.historyFrom?.(request.projectId)), now: Date.now() })
      : s.workerIds.filter(id => !projectRuns.some(r => r.id === id))
    // QQ is on for this prompt (its saved Confirm & start record, or switched on mid-run): the shared
    // review stands in for each task's own review step.
    const qqOn = !!s.stageConfirmation?.qq?.task.enabled
    const children = threads.map(t => {
      const r = t.head, e = s.stageEvidence?.[r.id]
      // In this prompt's row though its own saved origin is another prompt: a carry-on filed under
      // the prompt active then, or a task the grouping moved in from a mixed batch.
      const grouped = !same(r.submittedRequest, request)
      const files = [...new Set([...t.segments.flatMap(c => c.files ?? []), ...(e?.files ?? [])])]
      const sources = mine(artifacts(request.projectId, files))
      // Its delivery (request_review) is current while the very files it delivered are unchanged. Not
      // the whole thread's files: a carry-on's earlier segments were never part of what it delivered,
      // so comparing those kept the caller "running" and refused its own review ("Child <id> is running").
      const current = !!e && !!e.digests && e.startedAt === r.startedAt && savedDigests(e.digests) === plainDigests(mine(artifacts(request.projectId, e.files)))
      const finalReport = s.stageReports?.[r.id] || r.summary || ''
      const report = current ? e.report : finalReport
      const checkedSources = s.stageCheckDigests?.[r.id]
      // (A file of its removed worktree that can't be read any more is no change since its check.)
      const validChecks = checkedSources && mine(artifacts(request.projectId, r.files ?? [])).filter(a => !a.missing).every(a => a.digest && checkedSources.some(c => c.path === a.path && c.digest === a.digest))
      const observed = validChecks ? checkReader(request.projectId, r.id, r.files ?? []) : []
      const checks = current ? e.checks : validChecks ? observed.length ? observed : s.stageChecks?.[r.id] ?? [] : (r.check?.state === 'none' ? [{ command: 'No executable changes', ok: true, output: 'Worker completion check recorded no executable changes.' }] : [])
      // Its own review step and what comes after it (fixing what the review returns, the report) wait on
      // the shared review: open, they don't hold back the delivery that review needs (qqPlanOf).
      const plan = qqPlanOf(r.plan, current || (qqOn && !!r.endedAt))
      // It asked for the full review with these very files, on a check of its own that passed on them: it has handed
      // its work in, and what's left of its plan is for that review to judge. Never "running" for its own review,
      // however its plan's steps are typed or ticked (report 0ad1b492: "Child <its own id> is running" on a fresh worker
      // whose work and tests were done, and nothing but that worker could start the review).
      const handedIn = current && !!e.handedIn
      const unfinished = !handedIn && plan?.milestones.some(m => m.state !== 'done' && m.state !== 'skipped')
      // It handed its delivery in through request_review (current: its report, the checks that passed on these
      // very files) and ended only because that review couldn't start yet (another task held it back): its own
      // review step, blocked, is all that is open. Its blocked end is the review's wait, not a failure of its
      // work, so it doesn't hold back the very review it waits for ("Child <id> is blocked" on itself kept the
      // review from ever starting, and only resuming that worker could start it: report 0ff9b72e, 2026-10-30).
      // The review still runs on this evidence and decides; nothing is passed without it.
      const waitsOnReview = qqOn && current && !!r.endedAt && r.end?.kind === 'failed' && (handedIn || (!unfinished && r.end.failure === 'blocked' &&
        !!r.plan?.milestones.some(m => isReviewStep(m) && m.state === 'blocked')))
      // Its own acceptance line saying the review hasn't passed ("✗ Shared review — it won't start") is that same wait,
      // also while it still runs: it handed its work in for this very review (handedIn), so the review hasn't run yet
      // and can't have passed. Without this, a worker asking from inside its run (the intended flow) read as "failed"
      // on its own summary, and only its end could start the review (report 2026-11-04).
      const unmet = (text: string) => unmetBeyondLine(unmetTicks(text, r.check), r.mergeLine).filter(t => !((waitsOnReview || handedIn) && REVIEW_LINE.test(t.text)))
      const bad = (!waitsOnReview && (!!r.end || !!r.endedHow)) || !!r.sentBack || r.handedOver || r.switchTo || unmet(report).length > 0 || unmet(finalReport).length > 0 || (r.endedAt && r.check && !['passed', 'none'].includes(r.check.state))
      // Files it can't read in this folder any more (outside it, e.g. a removed worktree, or since
      // deleted) are no evidence either way; what it delivered itself (current) was read at delivery.
      const evidenced = !bad && !unfinished && !!report.trim() && (current || !!r.endedAt) &&
        checks.length > 0 && checks.every(c => c.ok) && (current ? sources.some(a => !!a.digest) : sources.length > 0 && sources.every(a => !!a.digest))
      // One rule with the card: a child the card counts as delivered (its final report, a check that
      // passed after its last change or nothing needing one, or a confirmation for its very end) is
      // delivered here too. Its changed files count as they are in the working tree, committed or
      // not, so later edits by other work don't undo it; the parent's own fingerprinted evidence
      // (above) still decides a QQ review. A task that changed nothing delivers its report alone.
      const byCard = !evidenced && !r.paused && deliveredByCard(plan === r.plan ? r : { ...r, plan }, finalReport)
      // Files it can't read in this folder any more are no evidence either way: the card's rule (or
      // its current delivery) already decided this delivery. Left out for every task, also one still running: a file
      // without a fingerprint is nothing the review can read (one of a removed worktree is named under `missing`), and
      // kept in a running sibling's list it refused every early look (partial) of the request with "Actual source and
      // artifact revisions are required." (Holy Hell, 2026-11-19: a sibling's deleted temp script). A delivery is
      // unchanged by it: `evidenced` above still needs every one of its files fingerprinted.
      const readable = sources.filter(a => !!a.digest && !a.missing)
      const delivered = evidenced || byCard
      // It ended without delivering and its repairs ran out: no longer holds the review of what the others delivered.
      const setAside = qqOn && !delivered && !!r.endedAt && !r.paused && ladderOf(t.segments, Date.now()).reported
      // It handed over: judged by the end of its carry-on chain, wherever that thread is filed (src/shared/handoverDelivery.ts).
      const chain = !r.paused && !delivered ? handoverVerdict(r, projectRuns, Date.now(), l => deliveryConfirmedFor(l) || deliveredByCard(l, s.stageReports?.[l.id] || l.summary || '')) : undefined
      // This project's files it changed that can't be read now (its worktree removed, no merged copy): never "report only".
      // Those that count as lost work (keptLost: not scratch, not a merged or long-settled task's) hold it back; the
      // others are still named for a review that reads its other files, and leave it "report only" when it has none.
      const unreadable = sources.filter(a => a.missing).map(a => a.path)
      const lost = keptLost(request.projectId, r, finalReport, unreadable)
      const named = (readableCount: number) => lost.length || readableCount ? unreadable : []
      if (chain?.state === 'delivered') {
        const own = sources.filter(a => !!a.digest)
        const missing = named(own.length)
        return { id: r.id, request: r.submittedRequest, state: 'delivered', revision: r.startedAt,
          report: `${carriedOnWords(chain.fact)} (${chain.latest.id}), which delivered: ${s.stageReports?.[chain.latest.id] || chain.latest.summary || ''}`.slice(0, 4000),
          sources: own, artifacts: [], checks: cardChecks(chain.latest),
          ...(!missing.length && own.every(a => isResearchFile(a.path)) ? { reportOnly: true as const } : {}), ...(grouped ? { grouped: true as const } : {}),
          ...(r.worker === RESEARCHER ? { research: true as const } : {}), ...(missing.length ? { missing } : {}) }
      }
      const state = chain ? chain.state : r.paused ? 'paused' : r.end?.kind === 'stopped' ? 'cancelled' : delivered ? 'delivered' :
        plan?.milestones.some(m => m.state === 'blocked') ? 'blocked' : bad ? 'failed' : r.endedAt ? 'blocked' : 'running'
      const missing = named(readable.length)
      return { id: r.id, request: r.submittedRequest, state, revision: current ? e.steps : r.startedAt,
        report: byCard ? finalReport : report, sources: setAside ? readable.filter(a => !!a.digest) : readable, artifacts: [], checks: byCard ? cardChecks(r) : setAside ? [] : checks,
        // (Its research report alone, saved with its Prior art card, is still a report, not a change.)
        // An empty list of readable files is "report only" only when it changed none of this project's files: one whose
        // files can't be read now names them (missing) instead of passing as "nothing to review".
        ...(delivered && !missing.length && readable.every(a => isResearchFile(a.path)) ? { reportOnly: true as const } : {}), ...(grouped ? { grouped: true as const } : {}),
        ...(r.worker === RESEARCHER ? { research: true as const } : {}), ...(missing.length ? { missing } : {}),
        ...(delivered && qqOn && !!r.endedAt && (waitsOnReview || handedIn || plan !== r.plan) ? { onReview: true as const } : {}),
        ...(setAside ? { setAside: true as const } : {}) }
    }) as PromptStageWork['children']
    const integration = s.stageIntegration
    // What a task a later one replaced left in the tree (promptGroups.ts replacedThreads) is still this request's
    // change: the review reads those files too, those it can still read.
    const stoodIn = group ? replacedThreads(group.threads) : undefined
    const leftBehind = stoodIn?.size ? mine(artifacts(request.projectId, group!.threads.filter(t => stoodIn.has(t.head.id)).flatMap(t => t.segments.flatMap(c => c.files ?? [])))).filter(a => !!a.digest) : []
    // The orchestrator checked the combined result and confirmed it (thread_edit delivered) for a
    // task's very end: a new run or a new end makes it stale, so the block can come back then.
    const confirmedBy = threads.map(t => t.head).find(r => r.deliveryConfirmed?.by === 'orchestrator' && deliveryConfirmedFor(r))
    // Its dispatch is over once the orchestrator's turn that handed it out has ended, or once every
    // task it started has ended with none still waiting to start. The "reply finished" mark alone
    // isn't enough: a conversation closed or moved to another account, a request taken out of the
    // queue, a card answer saved as its own request, or a turn whose input wasn't matched (a restart,
    // a forwarded message) all end without it, and with QQ off nothing else closed the dispatch, so a
    // finished task sat under "working" for hours on "Parent dispatch is running" (2026-10-24).
    const turnOver = !!s.replyFinished || !['queued', 'running', 'replacing'].includes(s.state)
    const allEnded = threads.length > 0 && !missing.length && !d.pending(request) && threads.every(t => !!t.head.endedAt && !t.head.paused)
    const shown = researchShownWith(request, s, group, children)
    // The combined result's files: those that can't be read now are named (missing), never left as "unverified" for
    // autoIntegrate to put together again with the same files, over and over.
    const integrated = integration ? mine(artifacts(request.projectId, integration.files)) : []
    const integrationMissing = integrated.filter(a => a.missing).map(a => a.path)
    return { ...(confirmedBy ? { confirmed: confirmedBy.deliveryConfirmed!.why } : {}), ...(shown.length ? { researchShown: shown } : {}), request, revision: s.revision + (s.stageWorkRevision ?? 0), promptRevision: s.revision, dispatch: s.state === 'failed' ? 'failed' : s.state === 'queued' ? 'queued' :
      turnOver || allEnded || (integration && !missing.length && children.length && children.every(c => c.state === 'delivered') && !d.pending(request)) ? 'closed' : 'running', expectedChildIds: [...children.map(c => c.id), ...missing],
      pendingDelegations: d.pending(request), children,
      integration: integration ? { summary: integration.summary + (s.revisions.length ? `\nCurrent saved user revision: ${s.revisions.at(-1)!.text}` : ''), checks: integration.checks, artifacts: [...integrated.filter(a => !a.missing), ...leftBehind], ...(integrationMissing.length ? { missing: integrationMissing } : {}), ...(integration.workerId && !integration.auto && !integration.summary.startsWith(AUTO_INTEGRATED) ? { by: { id: integration.workerId, files: [...integration.files] } } : {}) } : { summary: '', checks: [], artifacts: [] } }
  }
  const stages = createPromptStageController({
    folder: d.folder, id: randomUUID, work, now: Date.now,
    load: key => byKey(key)?.promptStages,
    save: (key, value) => { const s = byKey(key); if (!s) throw Error('Saved prompt is unavailable.'); s.promptStages = value; save(s) },
    confirmation: r => record(r)?.stageConfirmation,
    decision: id => decisions.get(id)
  })
  function ensure(r: SubmittedRequest) {
    const s = record(r)
    if (!s?.stageConfirmation) return false // legacy provenance/settings stay unknown
    // Saved before the account move kept its stage owner in step: repaired in place, once.
    if (syncStageOwner(s)) save(s)
    stages.initialize(r)
    const k = promptKey(r)
    if (!recovered.has(k)) { recovered.add(k); stages.recover(r) }
    standingRule(r)
    return true
  }
  // The owner's standing rule not to be asked about concepts (their safety guide): a concept stage still
  // waiting is recorded as approved by it, with the guide's own line as its audit. Cheap checks first:
  // this runs on every view. Never over the owner's own "Request changes" (approveConcept refuses that).
  function standingRule(r: SubmittedRequest): void {
    const st = record(r)?.promptStages
    if (!st?.confirmation.concept || st.conceptApproval || st.concept?.decision) return
    let line: string | undefined
    try { line = guideSkipsConceptQuestions(d.safetyGuide?.(r.projectId)) } catch { return }
    if (line) stages.approveConcept(r, { by: 'standing-rule', why: line, at: Date.now() })
  }
  // The prompt whose row holds the helper, unless the orchestrator filed it under another request by id (namedRequest):
  // then it isn't that row's task for its stages and review (its note, its request_review), and requestQQ places it.
  function origin(p: string, id: string): SubmittedRequest | undefined {
    const placed = rowOrigin(p, id)
    if (!placed) return
    const named = namedRequest(p, id)
    return named && promptKey(named) !== promptKey(placed) ? undefined : placed
  }
  function rowOrigin(p: string, id: string): SubmittedRequest | undefined {
    if (!id || id === 'orchestrator') return
    const r = d.runs(p).find(r => r.id === id)?.submittedRequest
    if (r && r.projectId === p && ensure(r) && groupsOf(p).find(g => g.id === promptKey(r))?.threads.some(t => t.head.id === id)) return r
    // A carry-on (or a task the grouping moved) is filed under another prompt's row than its own saved
    // one: that row's prompt is its origin, as the card shows it. Without this its request_review was
    // judged by its run's own task id and answered "QQloop is off" while the row waited on QQ.
    // Fails closed: a removed project (or anything unreadable) has no origin.
    let g: ReturnType<typeof promptGroups>[number] | undefined
    try { g = records().some(s => s.projectId === p) ? groupsOf(p).find(g => !g.split && g.threads.some(t => t.head.id === id)) : undefined } catch { return }
    const s = g && records().find(s => s.projectId === p && !!s.submittedRequest && s.submittedRequest.submissionId === s.id && promptKey(s.submittedRequest) === g.id)
    if (s?.submittedRequest && ensure(s.submittedRequest)) return s.submittedRequest
  }
  // Evani.App's own passing re-run of the project's check for this worker (gate_recheck, ORCH-29), while every file it
  // covered is exactly as it was then; undefined otherwise. Only Evani.App writes `by: 'evani'` (recordRecheck).
  function evaniPass(p: string, id: string): QQInputs['checks'] | undefined {
    const r = origin(p, id)
    if (!r) return
    const s = record(r)!, own = s.stageChecks?.[id] ?? []
    if (!own.length || !own.every(c => c.by === 'evani' && c.ok)) return
    // Exactly the files it covered (recordRecheck saved them), each as it was then. A file edited since undoes it here,
    // and an Edit or Write by the worker undoes it at once (invalidate).
    const checked = s.stageCheckDigests?.[id] ?? [], now = artifacts(p, checked.map(c => c.path))
    if (!checked.some(c => !!c.digest) || !checked.every(c => now.some(a => a.path === c.path && a.digest === c.digest))) return
    return own.map(({ command, ok, output }) => ({ command, ok, output }))
  }
  // The files Evani.App's re-run of a worker's check covers (gate_recheck): its changed files inside `folder`, the
  // worktree or copy the check runs in (all of them when none is named), scratch files left out (scratchIn).
  function recheckFiles(p: string, id: string, folder?: string): string[] {
    const files = d.runs(p).find(w => w.id === id)?.files ?? []
    const root = folder || d.folder(p)
    const key = (f: string) => path.resolve(f).replace(/\\/g, '/').toLowerCase()
    const within = (f: string) => { if (!folder) return true; const root = key(folder).replace(/\/+$/, ''); return key(path.resolve(folder, f)).startsWith(`${root}/`) }
    // A file of its removed worktree counts by its merged copy (in the project folder, where the check then runs); a file
    // of a worktree that is still there doesn't (that worktree's own check covers it).
    const merged = (f: string) => { try { return !!d.digest(p, f).at } catch { return false } }
    return files.filter(f => {
      if (within(f)) return !scratchIn(f, root)
      const home = d.home?.(p, f)
      return !!home && within(home) && !scratchIn(home, root) && merged(f)
    })
  }
  // The saved request a helper belongs to by its own ids, for a helper origin() can't place in a request's
  // row (its row is another one, its own, or none): the request on its run, the request its start ids name
  // (Stage 5 S3, AgentRun.start: by its parent helper, the task it carries on, the turn that started it, saved
  // even while jobs.binding is in shadow), else the same for the thread it carries on. Its QQ task id when that
  // request has QQ on (the owner's checkbox on its card, or switched on mid-run), so its request_review runs
  // instead of being judged by its own per-task switch, which is off for a helper started in any later turn
  // (2026-10-30, Evani.Dev: "QQloop is off for this task" for the helpers of a request with QQ on). Only a
  // request with saved settings counts (a legacy one stays unknown); undefined: no request (a standalone helper).
  // qqId: the request's own QQ task id, on or off (qqLoopControl.ts consent: a helper holding another task keeps it).
  // `named`: the orchestrator filed it under that request by id (namedRequest), so the request decides, on or off, over
  // the per-task switch its run took from the turn (qqLoopControl.ts consent).
  function requestQQ(p: string, id: string): { request: SubmittedRequest; taskId?: string; qqId?: string; named?: true } | undefined {
    if (!id || id === 'orchestrator') return
    const chain = runChain(p, id)
    const qqOf = (s: SentRecord, named: boolean) => {
      const qq = s.stageConfirmation!.qq
      const on = !!qq?.task.enabled && typeof qq.id === 'string' && !!qq.id && stages.qqOn(s.submittedRequest!)
      return { request: s.submittedRequest!, ...(on ? { taskId: qq!.id } : {}), ...(typeof qq?.id === 'string' && qq.id ? { qqId: qq.id } : {}), ...(named ? { named: true as const } : {}) }
    }
    const named = namedSaved(p, chain)
    if (named) return qqOf(named, true)
    for (const run of chain) {
      for (const n of [run.submittedRequest, run.start?.request]) {
        const s = savedFor(p, n)
        if (s) return qqOf(s, false)
      }
    }
  }
  // The helper and the threads it carries on, newest first (at most 20; [] when the runs can't be read).
  function runChain(p: string, id: string): AgentRun[] {
    let runs: AgentRun[]
    try { runs = d.runs(p) } catch { return [] }
    const out: AgentRun[] = [], seen = new Set<string>()
    for (let run = runs.find(r => r.id === id); run && !seen.has(run.id) && seen.size < 20; run = run.continues ? runs.find(r => r.id === run!.continues) : undefined) {
      seen.add(run.id)
      out.push(run)
    }
    return out
  }
  // A saved request by its ids, with saved settings (a legacy one stays unknown), readied; else undefined. A helper's saved
  // start ids keep the owner the request had when it started; an account move changes the request's own (promptEngineer.ts
  // prepareClaudeAccountMove), so the same request in this project under its owner now still counts (its id is unique):
  // the promo film's review helper, named by its researcher's job, was told QQ is off after a move (2026-11-10).
  function savedFor(p: string, n: { submissionId?: unknown; owner?: unknown } | null | undefined): SentRecord | undefined {
    if (!n || typeof n.submissionId !== 'string') return
    const ok = (s: SentRecord) => s.projectId === p && s.id === n.submissionId && !!s.submittedRequest &&
      s.submittedRequest.submissionId === s.id && s.submittedRequest.projectId === p && s.submittedRequest.owner === s.owner && !!s.stageConfirmation
    const list = records()
    const s = list.find(s => ok(s) && s.owner === n.owner) ?? list.find(ok)
    return s?.submittedRequest && ensure(s.submittedRequest) ? s : undefined
  }
  // The request the orchestrator filed the helper (or the thread it carries on) under by id: run_worker_on_account's
  // `job` or `task` (Stage 5 S3 start ids, by 'named-job' or 'named-task'), saved even while jobs.binding is in shadow,
  // where the run itself is still filed by the turn's request. That turn can be another request (the owner's "check this
  // job" message, 2026-11-10: the promo film's review helper was told QQ is off though the owner ticked it on the film's
  // request). Never words or time: only ids the orchestrator gave, resolved to a saved request.
  function namedSaved(p: string, chain: AgentRun[]): SentRecord | undefined {
    for (const run of chain) {
      const by = run.start?.by
      if (by !== 'named-job' && by !== 'named-task') continue
      const s = savedFor(p, run.start?.request)
      if (s) return s
    }
  }
  function namedRequest(p: string, id: string): SubmittedRequest | undefined {
    return namedSaved(p, runChain(p, id))?.submittedRequest
  }
  // When its review last began (0: never reviewed).
  function lastReviewed(r: SubmittedRequest): number {
    const p = record(r)?.promptStages
    return (p && reviewedSince(p)) || 0
  }
  // The prompt's workers still going (not ended), as its card counts them.
  function liveWorkers(r: SubmittedRequest): string[] {
    if (!ensure(r)) return []
    const group = groupsOf(r.projectId).find(g => g.id === promptKey(r) && !g.split)
    const own = group ? countedThreads(group).map(t => t.head).filter(h => !h.endedAt && h.end?.kind !== 'stopped').map(h => h.id) : []
    // A fresh helper still building a delivered task's work, not linked to its thread (qqFixRouteCore.ts qqLiveHolders).
    let carriers: string[] = []
    try { carriers = group ? qqLiveHolders(work(r).children, fixRuns(r)) : [] } catch { carriers = [] }
    return [...new Set([...own, ...carriers])]
  }
  // Delivered tasks whose work was handed on to nobody known (qqFixRouteCore.ts qqOrphaned).
  function handedOn(r: SubmittedRequest): string[] {
    try { return qqOrphaned(work(r).children, fixRuns(r)) } catch { return [] }
  }
  // The job was stopped and nothing of it runs (src/shared/jobStop.ts): its saved stop, or the stop
  // that ended its last task. Its own runs only (cheap: a running review asks every second).
  function jobStop(r: SubmittedRequest): JobStop | undefined {
    let runs: AgentRun[]
    try { runs = d.runs(r.projectId).filter(w => same(w.submittedRequest, r)) } catch { return undefined }
    return jobStopOf(runs, record(r)?.stageStop)
  }
  // When its latest task ended (0: none ended, or its project can't be read).
  function lastEnded(r: SubmittedRequest): number {
    let group: ReturnType<typeof promptGroups>[number] | undefined
    try { group = groupsOf(r.projectId).find(g => g.id === promptKey(r) && !g.split) } catch { return 0 }
    return group ? Math.max(0, ...countedThreads(group).map(t => t.head.endedAt ?? 0)) : 0
  }
  // The task of a request that wrote this file, for a concept card the orchestrator asks (it has no
  // request of its own): newest first, the first whose request has saved settings. Undefined when no
  // task of any request wrote it.
  function authorOf(p: string, file: string): string | undefined {
    const key = (f: string) => path.resolve(d.folder(p), f).replace(/\\/g, '/').toLowerCase()
    let want: string
    try { want = key(file) } catch { return undefined }
    const runs = [...d.runs(p)].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
    for (const run of runs) {
      if (!(run.files ?? []).some(f => { try { return key(f) === want } catch { return false } })) continue
      if (origin(p, run.id)) return run.id
    }
    return undefined
  }
  function proposal(p: string, workerId: string, stage: 'research' | 'concept', cardId: string, file: string, options: { id: string; text: string }[]) {
    // The orchestrator's concept card: the request is the one whose task wrote the concept page.
    if (stage === 'concept' && workerId === 'orchestrator') {
      const author = authorOf(p, file)
      if (!author) throw Error("No task of a request wrote that concept page, so the card can't be tied to a request. Name the page the concept task wrote, or, if the owner already approved it on another card, record that with thread_edit concept_approved.")
      workerId = author
    }
    const r = origin(p, workerId)
    if (!r) throw Error('A worker with a saved originating prompt is required.')
    const s = record(r)!, run = d.runs(p).find(r => r.id === workerId)!
    const { path: artifactPath, digest } = d.digest(p, file), artifact = { path: artifactPath, digest }
    const old = s.stageEvidence?.[workerId]
    s.stageEvidence = { ...s.stageEvidence, [workerId]: { steps: -1, startedAt: run.startedAt, report: '', checks: [], files: [...new Set([...(old?.files ?? []), artifact.path])] } }
    stages.propose(r, stage, { cardId, workerId, artifact, options })
    return r
  }
  function decide(r: SubmittedRequest, stage: 'research' | 'concept', cardId: string, kind: PromptStageDecision['kind'], selectedIds: string[], requirements: string[]) {
    const slot = stages.get(r)[stage]
    if (slot?.proposal.cardId !== cardId) return false
    decisions.set(cardId, { id: cardId, request: r, stage, cardId, artifactDigest: slot.proposal.artifact.digest, kind, selectedIds, requirements })
    try { return stages.applyDecision(r, stage) } finally { decisions.delete(cardId) }
  }
  // A saved research report (its Prior art card) attached to a request by the orchestrator: named in a
  // worker's brief, or research_resolve (researchCore.ts attach). The file must be in the research folder.
  function adoptResearch(r: SubmittedRequest, cardId: string, file: string, options: { id: string; text: string }[]): boolean {
    if (!ensure(r)) throw Error('This request has no saved settings.')
    return stages.adopt(r, { cardId, workerId: 'orchestrator', artifact: d.digest(r.projectId, file), options, adopted: true })
  }
  // The project's requests whose "Research first" choice still waits (none picked yet), with what the
  // research cards match them by: the request's title and its workers' task titles.
  function researchWaiting(p: string) {
    return records().filter(s => s.projectId === p && !!s.submittedRequest && s.submittedRequest.submissionId === s.id && s.submittedRequest.projectId === p &&
      s.stageConfirmation?.research === 'requested' && !!s.promptStages && !s.promptStages.research?.decision).map(s => {
      const r = s.submittedRequest!
      const runs = d.runs(p).filter(run => same(run.submittedRequest, r))
      return { request: structuredClone(r), title: s.title ?? s.brief?.title ?? briefSummary(s.card?.result?.brief)?.title ?? '', tasks: runs.map(run => run.task ?? '').filter(Boolean),
        sentAt: s.sentAt ?? 0, live: runs.some(run => !run.endedAt), cardId: s.promptStages!.research?.proposal.cardId }
    })
  }
  // The request's research choice no longer waits on this card: picked (from any card), or another card replaced it.
  function researchSettledFor(r: SubmittedRequest, cardId: string): boolean {
    const p = record(r)?.promptStages
    if (!p || p.confirmation.research !== 'requested') return true
    return !!p.research?.decision || (!!p.research && p.research.proposal.cardId !== cardId)
  }
  // The prompt a running review began on, where it is saved now: the same submission in the same
  // project, among the project's current saved prompts, when the origin the review holds names no saved
  // prompt any more (an account move rewrote its owner while it ran: promptEngineer.ts
  // prepareClaudeAccountMove). Undefined when the origin still names it, or when nothing does (its
  // project changed account without carrying it): the review is then held, never passed.
  function moved(r: SubmittedRequest): SubmittedRequest | undefined {
    if (record(r)) return undefined
    const s = records().find(s => s.id === r.submissionId && s.projectId === r.projectId && !!s.promptStages && !!s.submittedRequest &&
      s.submittedRequest.submissionId === s.id && s.submittedRequest.projectId === s.projectId && s.submittedRequest.owner === s.owner)
    return s?.submittedRequest ? structuredClone(s.submittedRequest) : undefined
  }
  return {
    stages, origin, requestQQ, ensure, work, proposal, decide, adoptResearch, researchWaiting, researchSettledFor, moved,
    // Read-only work over many views at once (promptEngineer.ts emitSentEdits): prompt groups are
    // worked out once per project for the whole batch.
    // `carry` (from carry()): one list built in several read-only batches, a slice at a time
    // (promptEngineer.ts sentViewsSliced): the project's prompt groups and the files' fingerprints are
    // worked out once for the whole list, not once per slice. Between slices nothing is memoised here.
    batch<T>(fn: () => T, readOnly = false, carry?: BatchCarry): T {
      if (groupMemo) return fn()
      groupMemo = carry?.groups ?? new Map()
      const home = d.home
      // A journal path has the same merged home throughout one read-only list, just like
      // its fingerprint. Do not resolve it again for every historical prompt's review.
      if (readOnly && home) {
        const homes = carry ? (carry.homes ??= new Map<string, string | undefined>()) : new Map<string, string | undefined>()
        d.home = (p, file) => {
          const key = `${p}\0${file}`
          if (!homes.has(key)) homes.set(key, home(p, file))
          return homes.get(key)
        }
      }
      // `readOnly`: the caller only reads views (the sent-message list), so the saved records are read
      // once for the whole batch. Other batches may start work that saves a new prompt: they read afresh.
      if (readOnly) { recordsMemo = d.records(); digestMemo = carry?.digests ?? new Map(); viewReads = true }
      try { return fn() } finally { d.home = home; groupMemo = null; recordsMemo = null; byIdMemo = null; bySubmissionMemo = null; digestMemo = null; viewReads = false }
    },
    carry: (): BatchCarry => ({ groups: new Map(), digests: new Map() }),
    finalReport(p: string, id: string, text: string) {
      const r = origin(p, id)
      if (!r) return
      const s = record(r)!
      s.stageReports = { ...s.stageReports, [id]: keepFinalReport(s.stageReports?.[id], text) }; save(s)
    },
    checkOf(p: string, id: string): import('../shared/doneCheck').RunCheck | undefined {
      const r = origin(p, id)
      if (!r) return
      // Evani.App's own pass on exactly the files it covered (gate_recheck) stands while they do.
      if (evaniPass(p, id)) return { state: 'passed', failed: 0 }
      const s = record(r)!, run = d.runs(p).find(w => w.id === id)!
      const sources = artifacts(p, run.files ?? []), checked = s.stageCheckDigests?.[id] ?? [], checks = s.stageChecks?.[id] ?? []
      const current = sources.every(a => a.digest && checked.some(c => a.path === c.path && a.digest === c.digest))
      return { state: !current || !checks.length ? 'unchecked' : checks.every(c => c.ok) ? 'passed' : 'failing', failed: checks.filter(c => !c.ok).length }
    },
    observeActivity(p: string) {
      for (const s of records().filter(s => s.projectId === p && s.stageConfirmation && s.submittedRequest)) {
        const signature = JSON.stringify(d.runs(p).filter(r => same(r.submittedRequest, s.submittedRequest!)).map(r => [r.id, r.startedAt, !!r.paused, r.endedHow, r.end, !!r.sentBack, r.continues]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))))
        if (signature === s.stageLifecycle) continue
        if (s.stageLifecycle) s.stageWorkRevision = (s.stageWorkRevision ?? 0) + 1
        s.stageLifecycle = signature; save(s)
      }
    },
    invalidate(p: string, id: string) {
      const r = origin(p, id)
      if (!r) return
      const s = record(r)!
      s.stageWorkRevision = (s.stageWorkRevision ?? 0) + 1
      if (s.stageEvidence?.[id]) { delete s.stageEvidence[id].digests; s.stageEvidence[id].report = ''; s.stageEvidence[id].checks = [] }
      delete s.stageChecks?.[id]
      delete s.stageCheckDigests?.[id]
      save(s)
    },
    observeCheck(p: string, id: string, check: QQInputs['checks'][number]) {
      const r = origin(p, id)
      if (!r) return
      const s = record(r)!, run = d.runs(p).find(w => w.id === id)!
      // The latest run of the same check replaces its earlier one (checkIdentity: its check part, not
      // the whole command text); what a later run or a clean full check settled no longer stands.
      const key = checkIdentity(check.command, run.files ?? []).key
      const checks = standingChecks([...(s.stageChecks?.[id] ?? []).filter(c => checkIdentity(c.command, run.files ?? []).key !== key), check], run.files ?? [])
      s.stageChecks = { ...s.stageChecks, [id]: checks }
      s.stageCheckDigests = { ...s.stageCheckDigests, [id]: artifacts(p, run.files ?? []) }
      save(s)
    },
    setRounds(r: SubmittedRequest, cap: number) {
      const s = record(r)
      if (!s?.promptStages?.qq || s.promptStages.qq.pending || !s.stageConfirmation?.qq?.task.enabled) return
      s.stageConfirmation.qq.briefCap = qqRoundsOf(cap)
      s.promptStages.confirmation = structuredClone(s.stageConfirmation)
      if (s.promptStages.qq.state) {
        const before = s.promptStages.qq.state.stage
        s.promptStages.qq.state = qqReopenAtCap(qqSetCap(s.promptStages.qq.state, cap, 'run'))
        // Reopened: earlier refused tries ("it already used all its review rounds") no longer apply.
        if (before === 'capped' && s.promptStages.qq.state.stage !== 'capped') delete s.promptStages.qq.auto
      }
      save(s)
      return s.promptStages.qq.state
    },
    setChecks(reader: typeof d.checks) { checkReader = reader },
    // gate_recheck (ORCH-29): the files its check will cover (recheckFiles: inside `folder`, the one it runs in), read
    // before Evani.App runs it.
    sources(p: string, id: string, folder?: string): import('../shared/promptStages').PromptStageArtifact[] | undefined {
      if (!origin(p, id)) return
      return artifacts(p, recheckFiles(p, id, folder))
    },
    // gate_recheck only repairs a stale review blocker. If this very repair still stands,
    // report that fact without issuing another pass or extending the lifetime of the old one.
    recheckCurrent(p: string, id: string, command: string, current: readonly PromptStageArtifact[]): boolean {
      const request = origin(p, id)
      if (!request || !current.length || current.some(a => !a.digest || a.at)) return false
      const s = record(request)!
      const checks = s.stageChecks?.[id] ?? []
      const saved = s.stageCheckDigests?.[id] ?? []
      return checks.length === 1 && checks[0].by === 'evani' && checks[0].ok && checks[0].command === command &&
        saved.length === current.length && saved.every(a => !!a.digest && !a.at) && recheckMoved(saved, current).length === 0
    },
    // Evani.App's own run of the project's check for this worker (gate_recheck): a pass on these files is kept as the
    // worker's checks with `by: 'evani'`. 'changed' (and which): one of the files it covered changed while it ran, so it
    // counts for nothing; 'nothing': none of its files could be read, before or after, so there was nothing to record it
    // against (once read as 'changed', which no wait could ever cure); 'none': the worker's request has no saved stages.
    // Never touches the review itself. Only the files inside `folder` (the worker's own worktree or copy the check ran in)
    // count: another worker's merge into the project folder, or a scratch file, changed nothing the check covered. A file
    // missing both before and after is unchanged.
    // `basis` 'branch' (orchestratorUnstickCore.ts committedBasis): a finished thread whose side copy was merged and
    // removed. Its work is what its branch holds, and the caller has already compared that, before and after, file by
    // file. An edit to the project folder's working copy of one of its files while the check ran is then someone else's
    // uncommitted edit (the owner's, another job's, the check's own output), not its change: that file is left out of
    // what the pass covers (`skipped`), never counted for it, and the rest is recorded.
    recordRecheck(p: string, id: string, check: QQInputs['checks'][number], before: readonly import('../shared/promptStages').PromptStageArtifact[], at: number, folder?: string, basis: 'files' | 'branch' = 'files'): { gate: 'recorded' | 'changed' | 'nothing' | 'none'; changed?: string[]; skipped?: string[] } {
      const r = origin(p, id)
      if (!r) return { gate: 'none' }
      const s = record(r)!, now = artifacts(p, recheckFiles(p, id, folder))
      const moved = recheckMoved(before, now)
      if (basis === 'files' && moved.length) return { gate: 'changed', changed: moved }
      const kept = now.filter(a => !moved.includes(a.path))
      if (!kept.some(a => !!a.digest)) return { gate: 'nothing' }
      const skipped = moved.length ? { skipped: moved } : {}
      // A fail is named to the orchestrator and logged; the worker's own checks keep deciding (nothing is made worse).
      if (!check.ok) return { gate: 'recorded', ...skipped }
      s.stageChecks = { ...s.stageChecks, [id]: [{ ...check, by: 'evani', at }] }
      s.stageCheckDigests = { ...s.stageCheckDigests, [id]: kept }
      save(s)
      return { gate: 'recorded', ...skipped }
    },
    captureChecks(p: string, id: string) {
      const r = origin(p, id)
      if (!r) return
      // A pass Evani.App ran itself on these exact files stays until a file changes (its transcript still holds the
      // stale failure the re-run was asked for).
      if (evaniPass(p, id)) return
      const s = record(r)!, checks = checkReader(p, id, d.runs(p).find(w => w.id === id)?.files ?? [])
      if (checks.length) {
        s.stageChecks = { ...s.stageChecks, [id]: checks }
        s.stageCheckDigests = { ...s.stageCheckDigests, [id]: artifacts(p, d.runs(p).find(w => w.id === id)?.files ?? []) }
        save(s)
      }
    },
    view(r: SubmittedRequest) {
      if (!ensure(r)) return undefined
      const v = stages.view(r), research = record(r)?.stageToggles?.research
      // Research switched on mid-job (taskFlagToggleCore.ts): it informs the running work, it gates nothing.
      if (research && (v.research === 'off' || v.research === 'skipped')) v.research = research.state === 'delivered' ? 'delivered' : 'researching'
      // Evani.App starting the shared review by itself (qqAutoReviewCore.ts): retrying, or out of tries.
      const auto = record(r)?.promptStages?.qq?.auto
      if (auto?.error && v.qq !== 'passed' && v.qq !== 'accepted' && v.qq !== 'reviewing' && v.qq !== 'off') {
        // A try well past its time never ran (its timer was lost to a restart, or another review held
        // the project): not "retrying" any more, so the orchestrator and the help card take it up.
        const overdue = auto.attempts < QQ_AUTO_TRIES && !!auto.nextAt && Date.now() - auto.nextAt > QQ_AUTO_GRACE_MS
        if (!overdue) v.qqAuto = auto.attempts >= QQ_AUTO_TRIES ? 'blocked' : 'retrying'
        v.qqBlocked = auto.error
      } else if (!auto && (v.qq === 'pending' || v.qq === 'stale' || (v.qq === 'issues' && !record(r)?.promptStages?.qq?.issuesRerun))) {
        // Its last task only just ended: the app is about to start the review itself (an "issues" one
        // once, qqAutoReviewCore.ts issuesRerunDue).
        const ended = lastEnded(r)
        if (ended && Date.now() - ended < QQ_AUTO_GRACE_MS) v.qqAuto = 'retrying'
        // Every task ended with its issues still open and the app hasn't re-run it yet: it does that
        // by itself first, so it isn't put to the orchestrator, the repair ladder or the owner meanwhile.
        else if (v.qq === 'issues' && ended && !reviewHeldBy(v).length && !liveWorkers(r).length &&
          Date.now() - ended < QQ_AUTO_RECENT_MS) v.qqAuto = 'retrying'
        // A review that ran and is now out of date (its own work changed since): the app runs it again
        // by itself (qqAutoReviewCore.ts), so it isn't put to the orchestrator or the owner meanwhile.
        else if (v.qq === 'stale' && !reviewHeldBy(v).length && !liveWorkers(r).length &&
          Date.now() - Math.max(ended, lastReviewed(r)) < QQ_AUTO_RECENT_MS) v.qqAuto = 'retrying'
      }
      // Stopped (you or its orchestrator) with nothing of it running: its review is over, whatever its
      // in-progress mark says while a running review saves its work (src/shared/jobStop.ts). Passed stays passed.
      const stop = jobStop(r)
      if (stop) {
        v.stopped = stop
        delete v.qqAuto
        delete v.qqBlocked
        if (v.qq !== 'off' && v.qq !== 'passed' && v.qq !== 'accepted' && !v.blockers.includes(PARENT_QQ_NOTHING_CHANGED)) {
          v.blockers = v.blockers.filter(b => !/^Parent QQ is /.test(b)).concat('Parent QQ is stopped.')
          v.qq = 'stopped'
        }
      }
      return v
    },
    jobStop,
    // Its shared review is running, or due to start by itself any moment (its retry timer, or its last
    // task just ended): what a Stop for the whole project also stops (stopWork.ts).
    reviewActive(r: SubmittedRequest): boolean {
      const s = record(r), q = s?.promptStages?.qq
      if (!s || !q || !s.stageConfirmation?.qq?.task.enabled) return false
      if (q.pending || (q.auto?.nextAt ?? 0) > Date.now()) return true
      const ended = lastEnded(r)
      return q.state?.stage !== 'passed' && !!ended && Date.now() - ended < QQ_AUTO_GRACE_MS
    },
    // You or the orchestrator stopped work (stopWork.ts, the orchestrator's TaskStop): each request
    // `pick` names whose tasks have all ended is saved as stopped, so a review it has running ends
    // (after saving its work) and none starts. A request with a task still running isn't: its own
    // tasks' ends decide (jobStopOf). Returns the requests marked.
    markStopped(p: string, pick: (r: SubmittedRequest, runIds: string[]) => boolean, by: JobStopBy, at = Date.now()): SubmittedRequest[] {
      const out: SubmittedRequest[] = []
      for (const s of records()) {
        const r = s.submittedRequest
        if (s.projectId !== p || !r || r.submissionId !== s.id || !s.stageConfirmation) continue
        let runs: AgentRun[]
        try { runs = d.runs(p).filter(w => same(w.submittedRequest, r)) } catch { continue }
        if (runs.some(w => !w.endedAt || w.paused) || !pick(r, runs.map(w => w.id))) continue
        s.stageStop = { at, by }
        save(s)
        out.push(r)
      }
      return out
    },
    // The owner carried a stopped task back on (stopUndoCore.ts, his own click): each request `pick` names loses its
    // saved stop, so its review and fix rounds run as usual. Returns the requests changed.
    liftStopped(p: string, pick: (r: SubmittedRequest, runIds: string[]) => boolean): SubmittedRequest[] {
      const out: SubmittedRequest[] = []
      for (const s of records()) {
        const r = s.submittedRequest
        if (s.projectId !== p || !r || r.submissionId !== s.id || !s.stageStop) continue
        let runs: AgentRun[]
        try { runs = d.runs(p).filter(w => same(w.submittedRequest, r)) } catch { continue }
        if (!pick(r, runs.map(w => w.id))) continue
        delete s.stageStop
        save(s)
        out.push(r)
      }
      return out
    },
    // ---- The shared review started by Evani.App itself (qqAutoReviewCore.ts) ----
    // The project's prompts with QQ on (their own saved Confirm & start record, or switched on mid-run).
    qqRequests(p: string): SubmittedRequest[] {
      return records().filter(s => s.projectId === p && !!s.submittedRequest && s.submittedRequest.submissionId === s.id && s.submittedRequest.projectId === p &&
        !!s.stageConfirmation?.qq?.task.enabled && !!s.promptStages?.qq).map(s => s.submittedRequest!)
    },
    // The prompt's work revision (a task's start, end or change moves it): a new one re-arms the tries.
    workRevision(r: SubmittedRequest): number { const s = record(r); return s ? s.revision + (s.stageWorkRevision ?? 0) : 0 },
    // When its latest task ended (0 while one still runs, or none ended).
    lastEnded,
    lastReviewed,
    // Its orchestrator's turn is still going (queued, running or replacing, its reply not finished):
    // it may still hand out tasks. A conversation closed mid-reply is over (sentMessageEditsCore closed).
    dispatching(r: SubmittedRequest): boolean {
      const s = record(r)
      return !!s && ['queued', 'running', 'replacing'].includes(s.state) && !s.replyFinished
    },
    // A card's answer on Visual review's stop (qqLoopControl.ts): the saved state moved on, never a pass by itself.
    updateReviewState(r: SubmittedRequest, change: (state: import('../shared/qqLoop').QQState) => import('../shared/qqLoop').QQState): boolean {
      const s = record(r)
      if (!s?.promptStages?.qq?.state || s.promptStages.qq.pending) return false
      s.promptStages.qq.state = change(s.promptStages.qq.state)
      delete s.promptStages.qq.auto
      save(s)
      return true
    },
    issuesRerun(r: SubmittedRequest): number | undefined { return record(r)?.promptStages?.qq?.issuesRerun },
    markIssuesRerun(r: SubmittedRequest) {
      const s = record(r)
      if (!s?.promptStages?.qq) return
      s.promptStages.qq.issuesRerun = Date.now()
      save(s)
    },
    autoState(r: SubmittedRequest): PromptQQAuto | undefined { const a = record(r)?.promptStages?.qq?.auto; return a ? { ...a } : undefined },
    setAutoState(r: SubmittedRequest, auto: PromptQQAuto | undefined) {
      const s = record(r)
      if (!s?.promptStages?.qq) return
      if (auto) s.promptStages.qq.auto = { ...auto }
      else if (s.promptStages.qq.auto) delete s.promptStages.qq.auto
      else return
      save(s)
    },
    // The task that owns the shared review the app starts: the one that takes its fixes (fixOwner); with
    // none that can make changes (a request of read-only tasks), the most recent delivered one still owns
    // the review itself, so it runs, but its fixes go to nobody read-only (qqAutoReviewCore.ts handOn).
    autoOwner(r: SubmittedRequest): string | undefined {
      const own = fixOwner(r)
      if (own) return own
      const w = work(r), s = record(r)
      // The run that holds each task's work now; a task that handed it on to nobody known owns nothing (qqWorkHolder).
      let runs: FixRun[] = []
      try { runs = fixRuns(r) } catch { runs = [] }
      const held = (id: string | undefined) => (id ? qqWorkHolder(id, runs) : undefined)
      // Never a research helper: its Prior art report is not work a review (or its fixes) can belong to.
      const delivered = w.children.filter(c => c.state === 'delivered' && !c.research && runs.some(x => x.id === c.id && !x.stopped && !x.archived) && held(c.id) !== undefined)
      const lead = s?.stageIntegration?.workerId
      if (lead && delivered.some(c => c.id === lead)) return held(lead)
      const at = (id: string) => d.runs(r.projectId).find(x => x.id === id)?.endedAt ?? 0
      const pick = (list: typeof delivered) => [...list].sort((a, b) => at(b.id) - at(a.id))[0]?.id
      return held(pick(delivered.filter(c => same(c.request, r))) ?? pick(delivered.filter(c => c.grouped)))
    },
    fixOwner,
    // The request's own task a review owner stands for: itself when it is one; else the delivered task whose work it
    // holds now (a fresh helper of the same task not linked to its thread, qqWorkHolder). Only the request's own tasks may
    // begin its review (promptStagesCore.ts member), while the holder takes its picture requests and fixes.
    reviewAs(r: SubmittedRequest, id: string): string {
      const kids = work(r).children
      if (kids.some(c => c.id === id)) return id
      let runs: FixRun[] = []
      try { runs = fixRuns(r) } catch { return id }
      return kids.find(c => c.state === 'delivered' && !c.research && qqWorkHolder(c.id, runs) === id)?.id ?? id
    },
    // Who gets each of a round's findings: the task that made what it is about (src/main/qqFixRouteCore.ts).
    fixTargets(r: SubmittedRequest, issues: readonly import('../shared/qqLoop').QQIssue[], exclude?: ReadonlySet<string>) {
      const runs = fixRuns(r)
      return qqFixTargets({ issues, children: work(r).children, runs, owner: fixOwner(r, exclude), exclude })
        .map(t => ({ ...t, task: runs.find(x => x.id === t.to)?.task ?? t.to }))
    },
    fixRuns,
    openFixes(r: SubmittedRequest) { return structuredClone(record(r)?.promptStages?.qq?.state?.open ?? []) },
    fixSent(r: SubmittedRequest): QQFixSent | undefined { const f = record(r)?.promptStages?.qq?.fixSent; return f ? structuredClone(f) : undefined },
    setFixSent(r: SubmittedRequest, sent: QQFixSent | undefined) {
      const s = record(r)
      if (!s?.promptStages?.qq) return
      if (sent) s.promptStages.qq.fixSent = structuredClone(sent)
      else if (s.promptStages.qq.fixSent) delete s.promptStages.qq.fixSent
      else return
      save(s)
    },
    // A round whose fixes never reached a task that could make them is given back (qqRefundRound).
    refundRound(r: SubmittedRequest, round: number, why: string): boolean {
      const s = record(r)
      const state = s?.promptStages?.qq?.state
      if (!s?.promptStages?.qq || !state || s.promptStages.qq.pending) return false
      const next = qqRefundRound(state, round, why)
      if (next === state) return false
      s.promptStages.qq.state = next
      save(s)
      return true
    },
    // No worker described the combined result (nobody could call request_review): it is put together
    // from the tasks' own delivered reports, files and checks, which the review then reads afresh.
    // A saved combined result naming a file that can't be read any more ("Integration artifacts are
    // unverified": moved, deleted or renamed after its delivery) is put together again the same way.
    // Without that, nothing could clear it: only a worker's request_review rewrites it, and a request
    // led by a researcher has no worker with that tool (Evani.Dev material catalogue, 2026-10-27).
    // The review still runs over every task's current delivered files; nothing is waived.
    autoIntegrate(r: SubmittedRequest, workerId: string): boolean {
      const s = record(r)
      if (!s) return false
      const w = work(r)
      if (s.stageIntegration && !w.integration.artifacts.some(a => !a.path.trim() || !a.digest.trim())) return false
      // A research helper's Prior art report is the report itself, not a change for the review to read (promptStagesCore.ts reviewable).
      const files = [...new Set(w.children.filter(c => !c.research).flatMap(c => [...c.sources, ...c.artifacts].map(a => a.path)))]
      const checks = w.children.flatMap(c => c.checks).slice(-16)
      const reports = w.children.filter(c => !c.setAside).map(c => `- ${c.id}: ${c.report.replace(/\s+/g, ' ').trim().slice(0, 600)}`).join('\n')
      s.stageIntegration = { workerId, summary: `${AUTO_INTEGRATED} (no task could ask for it). Combined from the tasks' delivered reports:\n${reports}`, files, checks, auto: true }
      save(s)
      return true
    },
    // ---- Research / QQ switched on mid-job from the task card (taskFlagToggleCore.ts) ----
    toggles(r: SubmittedRequest) { return ensure(r) ? structuredClone(record(r)?.stageToggles ?? {}) : undefined },
    setToggle(r: SubmittedRequest, flag: 'research' | 'qq', toggle: import('../shared/taskFlagToggle').TaskFlagToggle) {
      const s = record(r)
      if (!s) throw Error('Saved prompt is unavailable.')
      s.stageToggles = { ...s.stageToggles, [flag]: structuredClone(toggle) }
      save(s)
    },
    // The prompt's saved Confirm & start record takes the QQ task the owner's confirmed click issued,
    // as if its box had been ticked: request_review's consent (promptStagesCore.ts qqOn) sees it on.
    enableQQ(r: SubmittedRequest, qq: { id: string; task: import('../shared/qqLoop').QQTask; defaultCap?: number; briefCap?: number | null }) {
      if (!ensure(r)) throw Error('This task has no saved settings to change.')
      const s = record(r)!
      if (!s.stageConfirmation || !s.promptStages) throw Error('This task has no saved settings to change.')
      if (s.stageConfirmation.qq?.task.enabled && s.promptStages.qq) return false
      s.stageConfirmation = { ...s.stageConfirmation, qq: structuredClone(qq) }
      s.qqTaskId = qq.id
      s.promptStages.confirmation = structuredClone(s.stageConfirmation)
      s.promptStages.qq = { taskId: qq.id }
      // The workers' stage guidance (guidance() above) is cached by revision: it now says QQ is on.
      s.promptStages.revision++
      save(s)
      return true
    },
    // Research switched on and still waiting for its report, across the project's saved prompts.
    researchAsked(p: string) {
      return records().filter(s => s.projectId === p && s.submittedRequest && s.stageToggles?.research?.state === 'asked')
        .map(s => ({ request: s.submittedRequest!, toggle: structuredClone(s.stageToggles!.research!) }))
    },
    liveWorkers,
    handedOn,
    // The saved request a card's key names, in this project only (the record's own origin).
    requestOf(p: string, key: string): SubmittedRequest | undefined {
      const s = records().find(s => s.projectId === p && !!s.submittedRequest && s.submittedRequest.submissionId === s.id && s.submittedRequest.projectId === p && promptKey(s.submittedRequest) === key)
      return s?.submittedRequest ? structuredClone(s.submittedRequest) : undefined
    },
    recordOf(r: SubmittedRequest) { const s = record(r); return s ? { job: s.job, state: s.state, replyFinished: !!s.replyFinished, title: s.title, cardId: s.card?.id } : undefined },
    // Called at the authenticated worker's tool boundary, never from arbitrary IDs in arguments.
    // `full`: its request_review asked for the full review, not an early look (partial): it has handed its work in.
    delivery(p: string, id: string, summary: string, files: string[], integration = true, full = false) {
      const r = origin(p, id)
      if (!r) throw Error('No saved originating prompt for this worker.')
      const s = record(r)!, run = d.runs(p).find(w => w.id === id)!
      // Files it can't read in this folder (outside it, a folder rather than a file, since deleted, or
      // behind a read permission) can't be reviewed: they are left out, and named when nothing is left.
      const all = artifacts(p, [...(run.files ?? []), ...files])
      const actual = all.filter(a => !!a.digest)
      if (!actual.length) throw Error(`Some source/artifact bytes could not be verified under the existing read permissions${all.length ? ` (${all.slice(0, 4).map(a => a.path).join(', ')}${all.length > 4 ? ', …' : ''}: outside this project folder, not a file, deleted or behind a read permission)` : ' (no changed files were found)'}.`)
      // Evani.App's own re-run of the project's check (gate_recheck, ORCH-29) on exactly these files decides while they
      // stay as they were: an older failure in the worker's transcript no longer blocks it. Any change undoes it.
      const own = evaniPass(p, id)
      const observed = own ? [] : checkReader(p, id, actual.map(a => a.path))
      const checks = own ?? (observed.length ? observed : s.stageChecks?.[id] ?? [])
      // Never loosened: a passing check of its own after its last change, or no review. The words say
      // which was missing (none seen, and what counts; or which one failed), so it can put it right.
      if (!checks.length || checks.some(c => !c.ok)) throw Error(localCheckRefusal(checks))
      const checked = s.stageCheckDigests?.[id] ?? []
      // Evani.App's own pass already proved every file it covered unchanged (evaniPass).
      if (!own && artifacts(p, run.files ?? []).some(a => !!a.digest && !checked.some(c => c.path === a.path && c.digest === a.digest))) throw Error('The source changed since its last observed check. Check the current source before review.')
      s.stageEvidence = { ...s.stageEvidence, [id]: { steps: s.stageEvidence?.[id]?.steps ?? run.steps, startedAt: run.startedAt, report: summary, files: actual.map(a => a.path), checks, digests: JSON.stringify(actual), ...(full ? { handedIn: true } : {}) } }
      if (integration) s.stageIntegration = { workerId: id, summary, files: actual.map(a => a.path), checks }
      save(s)
    },
    guidance(p: string, id: string): string | null {
      const r = origin(p, id)
      if (!r) return null
      const record = stages.get(r), cacheKey = `${promptKey(r)}:${id}`
      const cached = guidanceCache.get(cacheKey)
      if (cached?.revision === record.revision) return cached.text
      const g = stages.guidance(r, id)
      const reviews = qqReviewsOf(record.confirmation.qq?.task)
      const text = stageNoteText(JSON.stringify(g), !!record.confirmation.concept, !!record.qq, reviews?.negotiate ? { code: true, visual: !!reviews.visual, negotiate: true } : reviews?.visual ? { code: reviews.code, visual: true } : undefined)
      guidanceCache.set(cacheKey, { revision: record.revision, text })
      return text
    },
    // The per-step hooks use this one: the note goes with the first step and again only when its words change
    // (a step with the same note gets null), so it is not repeated on every tool call.
    guidanceStep(p: string, id: string): string | null {
      const text = this.guidance(p, id)
      if (!text) return null
      const key = `${p}:${id}`
      if (lastSent.get(key) === text) return null
      lastSent.delete(key)
      lastSent.set(key, text)
      while (lastSent.size > 400) lastSent.delete(lastSent.keys().next().value!)
      return text
    },
    // A compacted conversation may have lost the note (its PreCompact hook, orchestrator.ts): the next step carries it
    // again. One helper (its agent id) or, with none, every helper of the project (the orchestrator's own compaction,
    // or a hook that didn't say whose it was: a few repeated notes beat a helper working without its stage).
    forgetSentNote(p: string, id?: string): void {
      if (id) { lastSent.delete(`${p}:${id}`); return }
      for (const key of [...lastSent.keys()]) if (key.startsWith(`${p}:`)) lastSent.delete(key)
    },
    // thread_edit concept_approved: the orchestrator records an approval the owner (or "I'm away" for them)
    // already gave, on an answered card in this project asked after the request was sent (card), or by the
    // owner's standing rule in their safety guide (no card). Concepts only: never a publish or anything
    // outward. Returns the plain line said back, or throws a plain refusal.
    recordConceptApproval(p: string, threadId: string, why: string, card?: ConceptCardFacts | null): string {
      const r = origin(p, threadId) ?? requestQQ(p, threadId)?.request
      if (!r) throw Error('That thread belongs to no request with saved settings, so there is no concept stage to record.')
      const s = record(r)!
      if (!s.promptStages?.confirmation.concept) throw Error('Its request has no concept stage: nothing to approve.')
      const already = stages.conceptApprovedLine(r)
      if (already) return `Nothing to record: ${already}`
      const text = why.replace(/\s+/g, ' ').trim()
      if (text.length < 8) throw Error('Say in one plain sentence where the owner approved the concept (at least 8 characters).')
      if (card === undefined) {
        let line: string | undefined
        try { line = guideSkipsConceptQuestions(d.safetyGuide?.(p)) } catch { line = undefined }
        if (!line) throw Error("Name the answered card that approved it (concept_card), unless the owner's safety guide says not to ask about concepts. Nothing was recorded.")
        if (!stages.approveConcept(r, { by: 'standing-rule', why: line, at: Date.now() })) throw Error('The owner chose "Request changes" on its concept card, and a standing rule doesn\'t outweigh that. Nothing was recorded.')
      } else {
        const v = conceptCardApproval(card ?? undefined, p, s.sentAt ?? 0)
        if ('refused' in v) throw Error(`${v.refused} Nothing was recorded.`)
        const who = v.by === 'away' ? '"I\'m away" answered' : 'the owner answered'
        stages.approveConcept(r, { by: 'orchestrator', why: `${text} (${who} "${v.why.slice(0, 120)}")`, at: Date.now(), cardId: card!.id })
      }
      return stages.conceptApprovedLine(r) ?? 'Recorded.'
    },
    bindAsk(r: AskRequest, input: { prompt_stage?: { stage: 'concept'; artifact: string } }) {
      if (!input.prompt_stage) return
      if (r.original.options?.join('|') !== 'Approve concept|Request changes' || r.multi) throw Error('A concept card requires exactly Approve concept / Request changes.')
      // Already approved (the owner's standing rule, their earlier answer, or one recorded): no card.
      const known = r.agentId === 'orchestrator' ? authorOf(r.projectId, input.prompt_stage.artifact) : r.agentId
      const req = known ? origin(r.projectId, known) : undefined
      const line = req ? stages.conceptApprovedLine(req) : undefined
      if (line) throw Error(`No card was needed: ${line} Carry on with the work.`)
      const request = proposal(r.projectId, r.agentId, 'concept', r.id, input.prompt_stage.artifact, [{ id: '0', text: `${r.original.question}\n${r.original.reason}` }])
      r.promptStage = { request, stage: 'concept' }
    },
    answers(list: AskRequest[]) {
      for (const card of list) {
        // Your own answer, or "I'm away" picking the card's Recommended option (the owner's rule: concept
        // cards are approved with their recommended choice while away). Never EVANI AI or a lesson.
        const away = awayPickedRecommended(card)
        if (!card.promptStage || card.state !== 'answered' || (card.decidedBy !== 'user' && !away)) continue
        const r = card.promptStage.request
        if (!ensure(r)) continue
        const picked = card.answerOptions?.length === 1 ? card.answerOptions[0] : undefined
        // Away: only the structured pick counts (its answer text is the note the agent got, not your words).
        if (away) {
          if ((picked === 0 || picked === 1) && decide(r, 'concept', card.id, picked === 0 ? 'approved' : 'rejected', picked === 0 ? ['0'] : [], []) && picked === 0)
            stages.approveConcept(r, { by: 'away', why: card.auto?.option ?? 'Approve concept', at: card.answeredAt ?? Date.now(), cardId: card.id })
          continue
        }
        // A typed answer (a design pick, "go with B") approves unless it clearly says no.
        const kind = picked === 0 ? 'approved' : picked === 1 ? 'rejected' : picked === undefined ? conceptAnswerKind(card.answer) : undefined
        if (!kind) continue
        if (decide(r, 'concept', card.id, kind, kind === 'approved' ? ['0'] : [], card.answer ? [card.answer] : []) && kind === 'approved')
          stages.approveConcept(r, { by: 'owner', why: card.answer || 'Approve concept', at: card.answeredAt ?? Date.now(), cardId: card.id })
      }
    }
  }
}
