// Threads: the project side's overview of the work the orchestrator has
// handed out. Each thread is one task given to a worker agent (Opus, Sonnet or
// Haiku at some effort: the pill on its row says which).
//   Waiting on you    permission requests, blocked writes, and finished
//                     threads whose report asks you something
//   Working           agents running now, with what they're doing (each with
//                     Pause and Stop for just that job; a paused one shows
//                     "Paused" with Resume and Stop)
//   Ready for review  finished, with uncommitted changes (which files)
//   Verified          you've checked it; not committed yet
//   Committed         everything it changed is in a later commit
//   Resolved          ticked off by you, or finished with no changes
//   Archived          leftovers tidied out of the list (src/main/threadTidyCore.ts), with Restore
// Where a finished thread stands is worked out in the main process from its
// transcript and git (src/main/threadReview.ts).

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentRun, AppState, Project, ProjectActivity, Settings, ThreadMark, ThreadReview, ThreadReviews, ThreadState } from '../../../shared/types'
import { shownPromptGroups } from '../../../shared/threadTopics'
import { formatDateTime } from '../../../shared/dateFormat'
import type { FileChanges } from '../App'
import { WORKER_MODEL_INFO, userRoster, workerByName, workerLabel, workerPolicyOf } from '../../../shared/workers'
import { api, errorText } from '../util'
import { openTranscript } from '../transcriptStore'
import { ConversationUsage, useProjectUsage, usageText } from '../agentUsage'
import { workerModelPill, workerUsesClaudePlan } from '../../../shared/workerRuntime'
import ThreadMessages, { ThreadMessagesPill } from './ThreadMessages'
import { ChromeBadge } from './Chrome'
import { WorkerAccountPill } from './AccountControl'
import { useCodexWorkerAccounts, useProviderAccounts } from '../providerStore'
import { useModelToggles } from '../modelCatalogStore'
import { ThreadContext, contextIdsFor, useThreadContexts } from './ContextMeter'
import { pendingAsks, showAsk, useAsks } from '../askStore'
import { waitingAskRows } from '../../../shared/askShow'
import { heldOpenAiStarts } from '../../../shared/openAiHeldStart'
import { HeldOpenAiRow } from './HeldOpenAiRow'
import ThreadReport from './ThreadReport'
import { JobButtons, WorkButtons } from './WorkControls'
import { jobPausedText, listWorkTarget, workTarget, workTargetText } from '../../../shared/stopWork'
import { resumeJob, useJobPauses } from '../workStore'
import { useChatFlags } from '../chatStore'
import ProjectGoal from './ProjectGoal'
import { ProjectMenu } from './ConversationMenu'
import { goalOf } from '../../../shared/projectGoal'
import { milestonePhase, noPlanView, planView, waitingOnUser } from '../../../shared/milestones'
import { groupCompleted, planWaitsForReview, taskCompleted } from '../../../shared/rowTimeline'
import { openCardFor, shownThreadState, waitingOnYouCount } from '../../../shared/waitingOnYou'
import { settleSections, type SettleInput, type SettleState } from '../../../shared/sectionSettle'
import MilestoneBar from './MilestoneBar'
import { TimeSplitLine, TimelineHost, useTimeSplits } from './WhereTimeGoes'
import JobTimeline, { usePlansOn } from './JobTimeline'
import JobFilesLine, { filesOfJobs } from './JobFiles'
import { WatchChips } from './WatchButtons'
import { handoverMarkers, keepBehindFill, pendingHandoverMarker } from '../../../shared/handoverMark'
import { continueFromChain } from '../../../shared/planCarry'
import { endRowText, hasGivenUp, START_WAIT_MS, stillGoing } from '../../../shared/workerEnd'
import { archivedOffer, carriedOnLabel, tryAgainFailedNote, tryAgainOrchestratorMessage } from '../../../shared/archivedThread'
import { carryOnOffered } from '../../../shared/stopUndo'
import { helpOf } from '../../../shared/threadHelp'
import { ACTION_LABEL, actionLabel, cardStands, recoveryCard, recoveryLine } from '../../../shared/threadRecovery'
import { retryableReviewStep } from '../../../shared/qqAuto'
import ReviewStepRetry, { REVIEW_RETRY_HINT } from './ReviewStepRetry'
import { beingFixed } from '../../../shared/stepBlock'
import { combineUsage, groupThreads, handoverWhy, type ThreadGroup } from '../../../shared/threadChain'
import { handingOver, switchCurrent, switchNoteShown, switchView } from '../../../shared/workerSwitch'
import { ASK_FIRST_BADGE, askFirstRow, askFirstTitle } from '../../../shared/askFirst'
import AdminJobLine from './AdminJobLine'
import { codexSwitchChoices } from '../../../shared/codexWorkerChoices'
import { WorkerSwitchConfirm, WorkerSwitchPill, WorkerSwitchStatus } from './WorkerSwitch'
import { END_WHY, TIDIED_SHOWN_MS, tidiedText } from '../../../shared/threadTidy'
import { QQ_ROUNDS_MAX, QQ_ROUNDS_MIN, qqFinal, qqHistory, qqReviewMarkers, qqStageView, type QQState } from '../../../shared/qqLoop'
import { createPortal } from 'react-dom'
import SendToOrchestratorButton from './SendToOrchestratorButton'
import { statusLabel, viewOf } from '../../../shared/threadView'
import { TAB_STALL_TEXT, TAB_WAIT_TEXT, tabStalled, tabWaiting } from '../../../shared/tabHelper'
import { liveWork, supersededPackers, workingCounts } from '../../../shared/workingTruth'
import { carriedFact, carriedOnWords, handoverLeftover } from '../../../shared/carriedOn'
import { waitIndex, waitLine } from '../../../shared/dependencyWait'
import { closeThreadView, openThreadView, threadViewNow, useThreadView, useThreadViewHost } from '../threadViewStore'
import ThreadView, { type ThreadAction } from './ThreadView'
import { childProgressIn, countedThreads, groupReviewMarks, historyKeptFrom, ownSubmission, promptGroups, promptNeedsThread, promptKey, promptProgress, type PromptGroup, type PromptSection } from '../../../shared/promptGroups'
import RunStatusChip, { type StatusJob } from './RunStatusChip'
import { cappedReview } from '../../../shared/cappedReview'
import { ComputerQueueButton, ComputerQueuePanel, QueueRowChip } from './ComputerQueuePanel'
import ThreadsLegend from './ThreadsLegend'
import { queueEntryOf, useComputerQueue, useQueueClock } from '../computerQueueStore'
import { rowLine } from '../../../shared/computerQueue'
import { CHIP_CLASS, compareView, forbiddenShown, headerCounts, jobIndex, MENTION_CLASS, PILL_CLASS, RECORD_SECTION_TITLES, recordOfRuns, recordProgress, recordsOfRow, rowShown, shownOf, TAB_CLASS, type ReadersDiff, type ReaderView, type Shown } from '../../../shared/jobStatus'
import { recordHolds } from '../../../shared/threadOverview'
import { phoneRowShown, phoneShown } from '../../../shared/jobPhone'
import type { JobAction } from '../../../shared/jobCore'
import { useHidesOnPhone, usePcRecord } from '../phoneJobs'
import { mentionStatusOf } from '../../../shared/mentions'
import { archivedLine, endKind, rowQQ, rowStatusLine, runStatus } from '../../../shared/runStatus'
import { heldWait, lastMove, waitLine as recordedWaitLine, waitsForYou } from '../../../shared/jobWaits'
import { mergeLineEvidence } from '../../../shared/mergeLine'
import { PENDING_LABEL, repeatsGroupReason } from '../../../shared/pendingAction'
import { useQueue } from '../queueStore'
import { useSentMessageEdits } from '../sentMessageEditsStore'
import PromptGroupRow, { type PromptFocus } from './PromptGroupRow'
import ThreadCheckButton from './ThreadCheckButton'
import { childCheckable, rowCheckable, sectionCheckable } from '../../../shared/threadCheckIn'
import { displayTitle } from '../../../shared/promptSmartTitle'
import { threadTitleOf, threadTitles } from '../../../shared/threadTitle'
import { promptTimeline } from '../../../shared/promptTimeline'
import { ROW_BUTTON, commentDraft, durationText, groupTotals, runAccountName, runEstimate, usageChipText, type RowFacts } from '../../../shared/threadRowModel'
import { LiveElapsed } from '../liveClock'
import { useAiAccounts } from '../aiAccountStore'
import { accountOption } from '../../../shared/aiAccounts'
import { workerProviderName } from '../../../shared/workerRuntime'
import { rememberedReviewState } from '../../../shared/rememberedReview'
import { cardThreadLabel } from '../../../shared/cardThreadLabel'
import { JobHandoff, useJobHandoff, type HandoffJob } from './JobHandoff'
import JobOriginBadge, { useJobOriginFacts } from './JobOriginBadge'
import CeoModeBadge from './CeoModeBadge'
import { jobShowsCeoBadge } from '../../../shared/jobPermission'
import { jobOrigin } from '../../../shared/jobOrigin'
// How often the Threads tab compares its views with the job record (Stage 5 S2, jobs.readers).
const READERS_EVERY_MS = 3_000
const PAGE = 10 // rows shown per section before "Show more"

function ago(time: number): string {
  const s = Math.max(0, (Date.now() - time) / 1000)
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

const duration = durationText // "8m 7s" (src/shared/threadRowModel.ts)
// A Codex helper runs to its end: it can't be paused at a step (Stop only).
const isCodexRun = (run: AgentRun) => !!run.codexThreadId || !!run.codexModel || /^codex\b/i.test(run.model ?? '')

// A clock time for a worker's start or end: "14:05", or "3 Oct 14:05" on another day.
// Kept formatters (src/shared/dateFormat.ts): every finished row formats its end time on each redraw.
function clock(time: number): string {
  const d = new Date(time)
  const hm = formatDateTime(d, { hour: '2-digit', minute: '2-digit' })
  return d.toDateString() === new Date().toDateString() ? hm : `${formatDateTime(d, { day: 'numeric', month: 'short' })} ${hm}`
}

// QQloop: the review stage under a thread's plan bar (round, five steps, status, a - / + for the round cap),
// and, with the row open, what the reviews caught. All wording comes from src/shared/qqLoop.ts.
function QQStage({ projectId, run, qq, open }: { projectId: string; run: AgentRun; qq: QQState; open: boolean }) {
  const view = qqStageView(qq)
  const hides = useHidesOnPhone()
  const set = (cap: number) => void api.setQQRounds(projectId, run.id, Math.min(QQ_ROUNDS_MAX, Math.max(QQ_ROUNDS_MIN, cap))).catch(() => {})
  const history = open ? qqHistory(qq) : []
  return (
    <>
      <div className="qq-stage" data-test="qq-stage" onClick={(e) => e.stopPropagation()}>
        <span className="qq-title" title={view.checks}>{view.title}</span>
        <span className="qq-steps">
          {view.steps.map((s) => (
            <span key={s.key} className={`qq-step ${s.look}`} aria-current={s.look === 'current' ? 'step' : undefined}>
              {s.text}
            </span>
          ))}
        </span>
        <span className={`qq-status ${view.tone}`}>{view.status}</span>
        {view.note && <span className="qq-partial" data-test="qq-not-checked">{view.note}</span>}
        {view.by && <span className="qq-partial qq-by" data-test="qq-by" title={view.by}>{view.by}</span>}
        {view.partial && (
          <span className="qq-partial" title="Only part of the job was reviewed this time">
            partial review
          </span>
        )}
        {view.canChangeCap && !hides('retry-review') && (
          <span className="qq-cap" title="How many full review rounds this job gets before it finishes anyway">
            <button aria-label="One fewer review round" disabled={qq.cap <= QQ_ROUNDS_MIN} onClick={() => set(qq.cap - 1)}>
              −
            </button>
            <button aria-label="One more review round" disabled={qq.cap >= QQ_ROUNDS_MAX} onClick={() => set(qq.cap + 1)}>
              +
            </button>
          </span>
        )}
      </div>
      {history.length > 0 && (
        <div className="qq-history" data-test="qq-history" onClick={(e) => e.stopPropagation()}>
          <div className="qq-history-title">What the review caught</div>
          {view.checks && <div className="qq-history-checks" data-test="qq-checks">{view.checks}</div>}
          {history.map((h, i) => (
            <div key={i} className="qq-history-item">
              <span className="qq-history-head">{h.head}</span>
              <span className="qq-history-when">{clock(h.when)}</span>
              {h.items.length > 0 && (
                <ul className="qq-history-lines">
                  {h.items.map((l, j) => (
                    <li key={j}>
                      {l.text}
                      {l.rows.length > 0 && (
                        <dl className="qq-gap" data-test="qq-gap">
                          {l.rows.map((r) => (
                            <div key={r.label} className="qq-gap-row">
                              <dt>{r.label}</dt>
                              <dd>{r.text}</dd>
                            </div>
                          ))}
                        </dl>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  )
}

const firstLine = (text?: string) => (text || '').split('\n').find((l) => l.trim())?.replace(/[#*`]/g, '').trim() || ''
// The row's model + effort pill: "Sonnet · medium" (title: the worker, its full model name and effort).
const modelPill = workerModelPill

interface Props {
  project: Project
  activity: ProjectActivity | undefined
  orchestratorRunning: boolean
  onStateChange: (state: AppState) => void
  changes?: FileChanges // files changed on disk: time to check git again
  onOpenGit?: () => void // switch to the Git tab
  onAsking?: (count: number) => void // finished threads whose report asks you something
  // The desktop: a click opens the thread full size in place of the orchestrator chat (ThreadView.tsx).
  // Off (the phone view): it expands in the list.
  openFull?: boolean
  // How jobs are grouped (Settings > App > Look): by topic (src/shared/threadTopics.ts) unless 'request'.
  groupBy?: Settings['threadGrouping']
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// One line on where a finished thread stands.
function reviewText(review: ThreadReview | undefined): string {
  if (!review) return ''
  const unc = review.uncommitted.length
  const com = review.committed.length
  if (review.state === 'resolved') return ''
  if (review.state === 'done') return 'Done (no changes)'
  if (review.state === 'committed' && review.commit) {
    const more = review.commits > 1 ? ` (+${plural(review.commits - 1, 'more commit')})` : ''
    return `Committed ${review.commit.short} · ${review.commit.subject}${more}`
  }
  if (review.unknown) return "Couldn't find its transcript, so which files it changed is unknown"
  if (review.noGit) return `${plural(unc, 'file')} changed (no git)`
  const files = com ? `Partly committed (${com}/${unc + com})` : `${plural(unc, 'file')} uncommitted`
  return review.state === 'verified' ? `Verified · ${files}` : files
}

// Memoised: the project panel around it re-renders for its own reasons (its tab bar re-fitting while a divider is
// dragged, a tab badge), and the list with all its cards only needs to when its own inputs change.
export default memo(ThreadsPanel)

function ThreadsPanel({ project, activity, orchestratorRunning, onStateChange, changes, onOpenGit, onAsking, openFull = false, groupBy }: Props) {
  const [archiving,setArchiving]=useState<string|null>(null)
  const [archiveError,setArchiveError]=useState('')
  const archivePrompt=async(key:string,restore=false)=>{setArchiving(key);setArchiveError('');try{onStateChange(await api.archivePrompt(project.id,key,restore));if(restore)setOpen(s=>({...s,failed:true}))}catch(error){setArchiveError(errorText(error))}finally{setArchiving(null)}}
  const archiveButton=(key:string,restore=false)=><button className="text-button thread-action" data-row-item="archive" data-test={restore?'prompt-restore':'prompt-archive'} disabled={archiving!==null} title={restore?'Move back to its previous section; keep all history':'Move to Archived; keep the prompt and all worker history'} onClick={e=>{e.stopPropagation();void archivePrompt(key,restore)}}>{archiving===key?'Moving…':restore?'Restore':'Archive'}</button>
  const [, setTick] = useState(0)
  // The computer queue (ComputerQueuePanel.tsx): each helper's heavy job, running or waiting for a slot.
  const computerQueue = useComputerQueue()
  const queueNow = useQueueClock([...computerQueue.running, ...computerQueue.waiting].some((e) => e.projectId === project.id))
  // The thread open full size in place of this project's chat (desktop only), and where it is drawn.
  const threadView = useThreadView()
  const viewAgent = openFull ? viewOf(threadView, project.id) : null
  const viewHost = useThreadViewHost()
  // OpenAI accounts a worker can be put on (it then runs as a Codex agent).
  const codexAccounts = useCodexWorkerAccounts()
  // Their Codex model lists: a Codex job's model menu offers its own account's OpenAI models (codexWorkerChoices.ts).
  const providerAccounts = useProviderAccounts()
  // Settings > Models' switches: an OpenAI model or effort switched off leaves the menu at once.
  const modelToggles = useModelToggles()
  const [open, setOpen] = useState({ waiting: true, working: true, awaiting: true, failed: true, review: true, verified: true, committed: true, resolved: false, archived: false })
  const [limits, setLimits] = useState<Record<string, number>>({})
  const [reviews, setReviews] = useState<{ projectId: string; data: ThreadReviews } | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  // Moving a running job to the owner's other PC: which PCs can take one now, and the moves (JobHandoff.tsx).
  const jobHandoff = useJobHandoff(project.id)
  // Evani.Link on and the project synced: each job row says which PC it was asked on (JobOriginBadge.tsx; nothing otherwise).
  const originFacts = useJobOriginFacts(project.id)
  // Threads whose "N workers" list is open (a thread carried on by fresh workers).
  const [segmentsOpen, setSegmentsOpen] = useState<Record<string, boolean>>({})
  const [collapsedPrompts, setCollapsedPrompts] = useState<Record<string, boolean>>({})
  const promptFocus = useRef<PromptFocus | null>(null)
  // Where each row is shown, so a moment's state never moves it (src/shared/sectionSettle.ts). Per project.
  const settleMemory = useRef<{ project: string; rows: Map<string, SettleState> }>({ project: project.id, rows: new Map() })
  const submissions = useSentMessageEdits(project.id)
  useEffect(() => { setCollapsedPrompts({}); setLimits({}) }, [project.id])
  const usage = useProjectUsage(project.id)
  const jobPauses = useJobPauses()
  const chatFlags = useChatFlags()
  // Switching a running job's worker (WorkerSwitch.tsx): the row waiting for its one-line confirm, and a refusal to show.
  const [switchAsk, setSwitchAsk] = useState<{ runId: string; to: string } | null>(null)
  const [switchBusy, setSwitchBusy] = useState(false)
  const [switchError, setSwitchError] = useState<{ runId: string; text: string } | null>(null)
  // Try again that couldn't start: its plain reason under the row, never nothing (src/shared/archivedThread.ts).
  const [tryNote, setTryNote] = useState<{ runId: string; text: string } | null>(null)
  // Try again: restarts it; when it can't, its reason shows on the row and the orchestrator is asked to
  // fix it or comment (the owner's rule: a retry never just doesn't happen). Resolves to whether it started.
  const tryAgain = (run: AgentRun): Promise<boolean> => {
    setTryNote(null)
    const failed = (why?: string) => {
      setTryNote({ runId: run.id, text: tryAgainFailedNote(why) })
      void api.sendChat(project.id, tryAgainOrchestratorMessage({ title: run.task, id: run.id }, why), [], 'queue', true).catch(() =>
        setTryNote({ runId: run.id, text: `${tryAgainFailedNote(why)} The orchestrator couldn't be told either.` }))
      return false
    }
    return api.threadTryAgain(project.id, run.id).then((started) => started || failed(), (e) => failed((e as Error)?.message))
  }
  const roster = userRoster(workerPolicyOf(project))
  // The accounts a job can have run on (Claude and OpenAI), for its row's real account name (threadRowModel.ts).
  const aiAccounts = useAiAccounts()
  const accountRefs = useMemo(() => [...aiAccounts.map(accountOption), ...codexAccounts], [aiAccounts, codexAccounts])
  // Each request's size on its card (the usage guess before a job has used anything).
  const sizeByRequest = useMemo(() => new Map(submissions.flatMap((s) => (s.submittedRequest && s.size ? [[promptKey(s.submittedRequest), s.size] as const] : []))), [submissions])
  // Each request by its key, and each request's stages by theirs, made once per change of the list: every row looks its
  // own up on every redraw (a find over the whole list per row, with the key rebuilt per entry, was a steady share of
  // the window's work while helpers report). The first match wins, as find() did.
  const submissionByKey = useMemo(() => {
    const m = new Map<string, (typeof submissions)[number]>()
    for (const s of submissions) if (s.submittedRequest) { const k = promptKey(s.submittedRequest); if (!m.has(k)) m.set(k, s) }
    return m
  }, [submissions])
  const stagesByKey = useMemo(() => {
    const m = new Map<string, NonNullable<(typeof submissions)[number]['stages']>>()
    for (const s of submissions) if (s.stages?.key && !m.has(s.stages.key)) m.set(s.stages.key, s.stages)
    return m
  }, [submissions])

  // Keep the times fresh while the window is shown (hidden or minimised: no re-render every
  // 5 s; they catch up the moment it's shown again). visibilitychange bubbles from the
  // document to the window, so the window listens.
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) setTick((n) => n + 1) }, 5000)
    const shown = () => { if (!document.hidden) setTick((n) => n + 1) }
    window.addEventListener('visibilitychange', shown)
    return () => { clearInterval(timer); window.removeEventListener('visibilitychange', shown) }
  }, [])

  const runs = activity?.runs ?? []
  const waiting = activity?.waiting ?? []
  // One row per thread: a worker carried on by a fresh one (its memory got long, a
  // pause, fresh hands) is part of its thread's row (src/shared/threadChain.ts). The
  // row is the latest worker's; the workers are listed inside it.
  const groups = useMemo(() => groupThreads(runs), [runs])
  const groupOf = useMemo(() => new Map<string, ThreadGroup<AgentRun>>(groups.map((g) => [g.head.id, g])), [groups])
  const groupsRef = useRef(groups)
  groupsRef.current = groups
  // What each waiting thread waits for (src/shared/dependencyWait.ts), one lookup per list.
  const waitOf = useMemo(() => waitIndex(runs), [runs])
  // Threads tidied out of the list (archived) show only under Archived, with Restore.
  const heads = groups.filter((g) => !g.head.archived).map((g) => g.head)
  const archived = groups.filter((g) => !!g.head.archived).map((g) => g.head).sort((a, b) => b.archived!.at - a.archived!.at)
  // A worker handing over to the one you switched it to still counts as working until that one starts.
  // So do a handover whose fresh worker hasn't started yet, and one Evani.App is picking back up (workerEnd.ts).
  // Working: a live worker only (src/shared/workingTruth.ts, one rule with list_threads and the header counts).
  const working = heads.filter((r) => liveWork(r, Date.now()))
  // In order of when each thread began, so a handover (a new head) never moves its row.
  const rootAt = new Map(runs.map((r, i) => [r.id, i]))
  working.sort((a, b) => (rootAt.get(groupOf.get(a.id)?.id ?? a.id) ?? 0) - (rootAt.get(groupOf.get(b.id)?.id ?? b.id) ?? 0))
  // Jobs you paused on their own (they wait in Working for Resume).
  const jobOf = (run: AgentRun) => jobPauses.find((v) => v.agentId === run.id)
  const isPaused = (run: AgentRun) => !!run.paused || jobOf(run)?.phase === 'paused' || jobOf(run)?.phase === 'resuming'
  // Restart & update waits for work to stop: a held thread then says "I'm waiting for a restart." (src/shared/pendingAction.ts)
  const updateHeld = useQueue(project.id)?.heldFor === 'update'
  // The header's counts: live workers that don't only wait for other work (workingTruth.ts workingCounts), as list_threads.
  const counted = workingCounts(heads, { now: Date.now(), paused: isPaused, awaiting: (r) => waitOf(r) !== null })
  const pausedCount = counted.paused
  const activeCount = counted.active
  // What the Working section's Pause and Stop would act on (null: nothing, so they hide).
  const rawTarget = workTarget({ connected: orchestratorRunning, replying: chatFlags.busy.has(project.id), rows: working })
  const target = listWorkTarget(rawTarget)
  // Workers' context and prompt cache (working ones, and finished ones whose cache may still be hot).
  const contexts = useThreadContexts(project.id, contextIdsFor(runs))
  // "Where time goes": each run's time split, for the line on its thread (WhereTimeGoes.tsx).
  const timeSplits = useTimeSplits(project.id)

  // Where each finished thread stands: checked when a thread finishes or is
  // marked, when files change, when the window gets focus, and every 30s
  // (to notice commits made elsewhere).
  const refreshReviews = useCallback(() => {
    const projectId = project.id
    api
      .getThreadReviews(projectId)
      .then((data) => setReviews({ projectId, data }))
      .catch(() => {})
  }, [project.id])
  const finishedKey = runs.map((r) => `${r.id}:${r.endedAt ?? ''}:${r.resolved ? 1 : 0}:${r.archived ? 1 : 0}`).join(',')
  useEffect(() => {
    const timer = setTimeout(refreshReviews, changes?.version ? 1000 : 0)
    return () => clearTimeout(timer)
  }, [refreshReviews, finishedKey, changes?.version])
  useEffect(() => {
    // The 30 s check runs git in the main process: only while the window is shown, and once
    // straight away when it's shown again (commits made meanwhile).
    const timer = setInterval(() => { if (!document.hidden) refreshReviews() }, 30_000)
    const shown = () => { if (!document.hidden) refreshReviews() }
    window.addEventListener('visibilitychange', shown)
    window.addEventListener('focus', refreshReviews)
    // Marked verified somewhere else (a "ready to check" card in the chat).
    window.addEventListener('vibedeck:thread-marked', refreshReviews)
    return () => {
      clearInterval(timer)
      window.removeEventListener('visibilitychange', shown)
      window.removeEventListener('focus', refreshReviews)
      window.removeEventListener('vibedeck:thread-marked', refreshReviews)
    }
  }, [refreshReviews])

  const reviewOf = (run: AgentRun) => (reviews?.projectId === project.id ? reviews.data.reviews[run.id] : undefined)
  // Every "needs you" item, answered ones too: a thread whose question you've dealt with no longer waits on you.
  const everyAsk = useAsks()
  const askOpen = useCallback((id: string) => everyAsk.some((r) => r.id === id && r.state === 'pending'), [everyAsk])
  // Until it's been checked this session, a finished thread shows where its last check put it (rememberedReview.ts),
  // else as Ready for review.
  const stateOf = (run: AgentRun): ThreadState => shownThreadState(reviewOf(run), run, project.id, everyAsk) ?? rememberedReviewState(run) ?? (run.resolved ? 'resolved' : 'review')
  const finished = heads.filter((r) => r.endedAt && !handingOver(r, Date.now()) && !stillGoing(r) && !hasGivenUp(r))
  // Ended early and three tries didn't finish it: needs you (Try again).
  const givenUp = heads.filter(hasGivenUp)
  // Stage 5 S1: a recorded wait for you sits under Waiting for you, whatever its run says (its session ended while it waited).
  const asking = [...finished.filter((r) => stateOf(r) === 'waiting'), ...heads.filter(waitsForYou)]
  const forReview = finished.filter((r) => stateOf(r) === 'review')
  const verified = finished.filter((r) => stateOf(r) === 'verified')
  const committed = finished.filter((r) => stateOf(r) === 'committed')
  const resolved = finished.filter((r) => stateOf(r) === 'resolved' || stateOf(r) === 'done')

  useEffect(() => onAsking?.(asking.length), [asking.length, onAsking])
  // Everything waiting on you ("needs you" items); answered in the chat. Blocked
  // writes and threads' reports have their own rows below, so they aren't listed twice.
  const allAsks = pendingAsks(everyAsk, project.id)
  // Threads ready to check aren't waiting on you either: they're under Ready for review.
  const asks = waitingAskRows(everyAsk, project.id)
  // Helper starts parked for your OK to run on ChatGPT (src/shared/openAiHeldStart.ts): a row each, with an account picker.
  const heldOpenAi = heldOpenAiStarts(everyAsk, project.id)
  const reportAsk = (agentId: string) => allAsks.find((r) => r.source === 'report' && r.agentId === agentId)
  // The open card a thread waits on (any of its workers'), the one its row names and opens.
  const cardOf = (run: AgentRun) => openCardFor(allAsks, project.id, (groupOf.get(run.id)?.segments ?? [run]).map((s) => s.id))
  // A handover handed on to the orchestrator is still being carried on while the orchestrator's turn for its
  // request goes on, or (just handed over) while it is replying now and a fresh worker may yet start.
  const carryOnLive = (run: AgentRun): boolean => {
    const own = run.submittedRequest && submissionByKey.get(promptKey(run.submittedRequest))
    if (own && ['queued', 'running', 'replacing'].includes(own.state) && !own.replyFinished) return true
    return chatFlags.busy.has(project.id) && Date.now() - (run.finishedElsewhere?.at ?? 0) < START_WAIT_MS
  }

  // Its milestone plan as a bar (src/shared/milestones.ts): none once committed, nor
  // for a finished thread until where it stands is known (so a committed one never flashes).
  // The step count each thread had when its current milestone began, noted as the window
  // sees it begin (not saved: after a reload it is estimated, see currentFill).
  const phaseMarks = useRef(new Map<string, { phase: string; steps?: number }>())
  const stepsAtPhaseStart = (run: AgentRun, plan: NonNullable<AgentRun['plan']>): number | undefined => {
    const phase = milestonePhase(plan)
    // The main process noted it as the plan changed (the handshake uses the same mark): the bar agrees with it.
    if (run.phaseMark?.phase === phase && run.plan === plan) return run.phaseMark.steps
    const seen = phaseMarks.current.get(run.id)
    if (!seen || seen.phase !== phase) {
      // Seen changing now: the count now is the count at the start. First sight of an
      // old plan: unknown, unless it began a moment ago.
      const live = !!seen || Date.now() - plan.updatedAt < 6000
      phaseMarks.current.set(run.id, { phase, steps: live ? run.steps : undefined })
    }
    return phaseMarks.current.get(run.id)!.steps
  }
  // Every handshake on a thread's bar so far (oldest first); just its own for a worker that isn't a thread's head.
  const handshakesOf = (run: AgentRun) => (groupOf.get(run.id)?.segments ?? [run]).map((s) => s.handoverAt)
  // keep: a task inside a batch keeps its bar once its changes are committed, so every task of the
  // batch has its timeline in the same place (a committed thread on its own drops its bar).
  const planOf = (run: AgentRun, parent = false, keep = false) => {
    // A fresh worker without a plan of its own yet shows the one it carries on.
    const before = run.plan ? undefined : [...(groupOf.get(run.id)?.segments ?? [])].reverse().find((s) => s.plan?.milestones?.length)?.plan
    const plan = run.plan ?? (before ? { ...before, outcome: undefined } : undefined)
    // Only a thread on its own waits for where it stands (src/shared/rowTimeline.ts): a batch task keeps its bar.
    if (!plan || planWaitsForReview({ parent, keep, ended: !!run.endedAt, reviewsKnown: reviews?.projectId === project.id })) return null
    const state = run.endedAt ? stateOf(run) : undefined
    const view = planView(parent ? { ...plan, outcome: undefined } : plan, {
      // Stage 5 S1: carried on after its wait: its step is under way again, not stopped.
      ended: !!run.endedAt && !run.end?.afterWait,
      paused: !run.endedAt && isPaused(run),
      waitingOnUser: waitingOnUser(run.id, allAsks, waiting, state),
      committed: !parent && !keep && state === 'committed',
      handedOver: !!run.handedOver,
      pace: { now: run.endedAt ?? Date.now(), steps: run.steps, startedAt: run.startedAt, stepsAtMilestoneStart: stepsAtPhaseStart(run, plan) },
      // The orchestrator is on its blocked step: "being fixed", not the red blocked mark (src/shared/stepBlock.ts).
      fixing: beingFixed({ ...run, plan }),
      // Stage 5 S1: its blocked step is a recorded wait: that step reads "Waiting for …", never blocked.
      ...(heldWait(run) ? { waitWords: recordedWaitLine(heldWait(run)!.for) } : {})
    })
    // Carried on from a worker before: the fill goes on from the thread's handshakes (src/shared/planCarry.ts).
    return view && continueFromChain(view, handshakesOf(run))
  }
  // Parents are a read-only aggregate of their own workers, never execution plans.
  // Grouped by topic (src/shared/threadTopics.ts): display only, each job's request is unchanged.
  const allPrompts = shownPromptGroups(runs, submissions, project.id, project.path, groupBy, Date.now())
  // Each thread's one name (src/shared/threadTitle.ts): the one its row shows, read by "@", list_threads, the phone and the other PC too.
  const titles = threadTitles(allPrompts)
  const titleOf = (run: AgentRun) => threadTitleOf(titles, run)
  // Threads that only wait for other running work (src/shared/dependencyWait.ts): Waiting, not Working or Needs help.
  const awaiting = heads.filter((r) => waitOf(r) !== null)
  const workingNow = working.filter((r) => !awaiting.includes(r))
  const legacySections: Record<PromptSection, AgentRun[]> = { waiting: asking, working: workingNow, awaiting, failed: givenUp, review: forReview, verified, committed, resolved, archived }
  // Older pack rounds a newer round's packer superseded (src/shared/workingTruth.ts): done, out of Working and Waiting.
  const superseded = supersededPackers(runs, Date.now())
  // A hand-over carried on by a later worker (src/shared/carriedOn.ts): its pill reads "Carried on by …", settled.
  const carriedWords = (run: AgentRun): string | undefined => { const c = liveWork(run, Date.now()) ? undefined : carriedFact(run, runs); return c ? carriedOnWords(c) : undefined }
  // A finished row's line when nothing runs for it: superseded by a newer round, its tab needs a look, or queued for its tab.
  const idleLine = (run: AgentRun): string => {
    const w = superseded.get(run.id)
    if (w) return `${w[0].toUpperCase()}${w.slice(1)}: a newer round's pack took over`
    const c = carriedWords(run)
    if (c) return `${c[0].toUpperCase()}${c.slice(1)}`
    if (tabStalled(run)) return `${TAB_STALL_TEXT}: nothing has run for its column for a while; the orchestrator is checking`
    return tabWaiting(run) ? `${TAB_WAIT_TEXT}: nothing runs for it until its tab wakes it` : ''
  }
  const promptFacts = {
    superseded: (run: AgentRun) => superseded.get(run.id),
    carrier: (run: AgentRun) => carriedFact(run, runs),
    archives:project.promptArchives,
    state: stateOf, paused: isPaused, now: Date.now(),
    report: (run: AgentRun) => reviewOf(run)?.report || run.summary,
    dependency: (run: AgentRun) => waitOf(run) !== null,
    elsewhere: (id: string) => runs.some(r => r.id === id),
    // A gone worker whose thread a later worker carries on isn't missing (promptGroups.ts missingWorkers).
    continued: (id: string) => runs.some(r => r.continues === id),
    // Only an open card in your list (the sidebar's tags, the phone's bell) waits on you (src/shared/waitingOnYou.ts).
    waiting: (run: AgentRun) => !!cardOf(run),
    card: (group: PromptGroup) => openCardFor(allAsks, project.id, group.threads.flatMap(t => t.segments.map(s => s.id)), group.split ? undefined : group.request),
    // Handed on to the orchestrator: carried on while its turn for this request (or its reply now) is still going.
    carryOnLive: (run: AgentRun) => carryOnLive(run),
    // What a thread in Pending action says it waits for (src/shared/pendingAction.ts).
    waitTitles: (run: AgentRun) => waitOf(run)?.titles ?? [],
    restart: (run: AgentRun) => updateHeld && isPaused(run),
    // Older requests whose helpers aged out of the saved list aren't Pending action (promptGroups.ts historyAgedOut).
    historyFrom: historyKeptFrom(runs, activity?.historyFrom)
  }
  const prompts = allPrompts.filter(group => promptNeedsThread(group, promptFacts))
  const promptProgressById = new Map(prompts.filter(g => g.request).map(g => [g.id, promptProgress(g, promptFacts)]))
  // Stage 5 S2 (switch jobs.readers): the job record's views ride on the activity (src/shared/jobStatus.ts). "on": each
  // row's section, its chip and reason line, and the thread view's pill come from them, the same words list_threads and
  // the phone get; "shadow": they are worked out beside today's and the differences are reported (nothing shown changes).
  // Stage 5 S7 (switch jobs.phone on, the phone page only): every job and task shows the PC's own words, with the quiet
  // clock drawn here; the buttons the one device table keeps on the PC are hidden. On the PC both read off.
  const pcWords = usePcRecord()
  const hides = useHidesOnPhone()
  const records = activity?.jobs
  const recordOn = records?.mode === 'on'
  const recIx = jobIndex(records?.views)
  const segIdsOf = (run: AgentRun) => [...(groupOf.get(run.id)?.segments ?? [run])].reverse().map((s) => s.id)
  const recordOfRun = (run: AgentRun): Shown | null => {
    if (!records) return null
    const hit = recordOfRuns(recIx, segIdsOf(run))
    const moved = lastMove(run)
    return hit ? phoneShown(hit.view, hit.task, { now: Date.now(), ...(moved ? { lastAt: moved } : {}) }, pcWords) : null
  }
  const rowRecords = new Map<string, Shown | null>(records ? prompts.map((g) => [g.id, phoneRowShown(recordsOfRow(recIx, { ...(g.request ? { requestId: g.request.submissionId } : {}), runIds: g.threads.map((t) => [...t.segments].reverse().map((x) => x.id)) }), { now: Date.now() }, pcWords, rowShown)]) : [])
  // Stage 5 S6 (switch jobs.plans on): every job row shows its timeline (JobTimeline.tsx), from the one job record, asked
  // again with each update the row gets (its record's seq when the views ride along; else each activity update).
  const plansShown = usePlansOn(project.id, activity)
  const activityTick = useMemo(() => Date.now(), [activity])
  const jobTimelineOf = (rowId: string, target: { requestId?: string; runIds: string[] }, seq?: number) =>
    plansShown ? <JobTimeline projectId={project.id} rowId={rowId} target={target} live={seq ?? activityTick} /> : null
  // Stage 5b C6 (switch files.view on): a job row names the files its job holds, from the shared file record riding on
  // the job views (records.files); off or shadow nothing rides along, so nothing is drawn.
  const jobFilesOf = (jobIds: readonly string[]) => {
    const f = filesOfJobs(records?.files, jobIds)
    return f ? <JobFilesLine files={f} /> : null
  }
  const rowJobIds = (target: { requestId?: string; runIds: string[][] }) =>
    records?.files ? recordsOfRow(recIx, { ...(target.requestId ? { requestId: target.requestId } : {}), runIds: target.runIds }).map((v) => v.jobId) : []
  // Where each row belongs now, then where it is shown: a move waits until the new place has held (src/shared/sectionSettle.ts).
  const rawSection = (group: (typeof prompts)[number]): SettleInput => {
    if (group.request) {
      const p = promptProgressById.get(group.id)!
      return { section: p.section, card: p.card?.id }
    }
    const head = group.threads[0].head
    const section = (Object.keys(legacySections) as PromptSection[]).find(key => legacySections[key].some(run => run.id === head.id)) ?? 'review'
    return { section, card: section === 'waiting' ? cardOf(head)?.id : undefined }
  }
  if (settleMemory.current.project !== project.id) settleMemory.current = { project: project.id, rows: new Map() }
  const settledSection = settleSections(settleMemory.current.rows, new Map(prompts.map(g => [g.id, rawSection(g)])), Date.now())
  // Stage 5 S2, on: a row with a job record sits where its record says, at once (a state changes only on events, so
  // there is nothing to hold for 45 s); a row with no record yet keeps today's place.
  const shownSection: Map<string, PromptSection> = recordOn ? new Map(prompts.map(g => [g.id, (rowRecords.get(g.id)?.tab as PromptSection | undefined) ?? settledSection.get(g.id)!])) : settledSection
  const promptSections = Object.fromEntries(Object.keys(legacySections).map(key => [key, prompts.filter(group => shownSection.get(group.id) === key)])) as Record<PromptSection, typeof prompts>

  // "Show" from the Chrome indicator in the sidebar: open that thread and bring it into view.
  useEffect(() => {
    const onShow = (e: Event) => {
      const { projectId, agentId, reply } = (e as CustomEvent<{ projectId: string; agentId: string; reply?: (found: boolean) => void }>).detail
      if (projectId !== project.id) return
      // An earlier worker of a thread shows as its thread's row.
      const group = groupsRef.current.find((g) => g.segments.some((s) => s.id === agentId))
      // A card's Open thread is told when the thread isn't in the list any more (projectTabOpen.ts), so it says so.
      // (Only once the list has loaded: an empty list may just not be read yet.)
      if (groupsRef.current.length) reply?.(!!group || groupsRef.current.some((g) => g.head.id === agentId))
      const rowId = group?.head.id ?? agentId
      const origin = groupsRef.current.find(g => g.head.id === rowId)?.head.submittedRequest
      if (origin) setCollapsedPrompts(c => ({ ...c, [promptKey(origin)]: false }))
      // The desktop opens it full size in place of the chat; the phone view expands its row.
      if (openFull) openThreadView(project.id, rowId)
      else setExpanded(rowId)
      setTimeout(() => document.querySelector(`[data-thread="${CSS.escape(rowId)}"]`)?.scrollIntoView({ block: 'nearest' }), 50)
    }
    window.addEventListener('vibedeck:show-thread', onShow)
    return () => window.removeEventListener('vibedeck:show-thread', onShow)
  }, [project.id, openFull])

  // Rows being marked right now: their ✓ / Undo wait, so a second click can't undo the first.
  const [marking, setMarking] = useState<Record<string, boolean>>({})
  const mark = (run: AgentRun, value: ThreadMark | null) => {
    setMarking((m) => ({ ...m, [run.id]: true }))
    return api
      .markThread(project.id, run.id, value)
      .then((data) => setReviews({ projectId: project.id, data }))
      .catch(() => {})
      .finally(() => setMarking((m) => { const next = { ...m }; delete next[run.id]; return next }))
  }
  const markedOf = (run: AgentRun) => !!(reviewOf(run)?.mark ?? run.resolved)
  const filesOf = (run: AgentRun) => { const r = reviewOf(run); return !!r && r.uncommitted.length + r.committed.length > 0 }
  // The jobs a group's ✓ marked (this session), for its Undo.
  const [groupMarked, setGroupMarked] = useState<Record<string, string[]>>({})
  const reviewAction = (group: PromptGroup, key: PromptSection) => {
    if (hides('mark')) return undefined // Verified / Resolved are the PC's (the one device table; S7, the phone page)
    const busy = group.threads.some((t) => marking[t.head.id])
    const undo = (groupMarked[group.id] ?? []).flatMap((id) => runs.filter((r) => r.id === id && markedOf(r)))
    if (undo.length) return (
      <>
        <span className="thread-status verified" data-test="prompt-reviewed">✓ Reviewed</span>
        <button className="text-button thread-action" data-test="prompt-review-undo" disabled={busy}
          title="Undo: put these jobs back where they stood"
          onClick={(e) => {
            e.stopPropagation()
            setGroupMarked((m) => { const next = { ...m }; delete next[group.id]; return next })
            for (const run of undo) void mark(run, null)
          }}>↺ Undo</button>
      </>
    )
    if (key !== 'review') return undefined
    const marks = groupReviewMarks(group, promptFacts, filesOf, markedOf)
    if (!marks.length) return undefined
    return (
      <button className="text-button thread-action" data-test="prompt-review-done" disabled={busy}
        title="You've checked this work: jobs with changes move to Verified, the rest to Resolved"
        onClick={(e) => {
          e.stopPropagation()
          setGroupMarked((m) => ({ ...m, [group.id]: marks.map((x) => x.run.id) }))
          for (const x of marks) void mark(x.run, x.mark)
        }}>{marks.length > 1 ? '✓ Mark all reviewed' : '✓ Mark reviewed'}</button>
    )
  }

  // Move a running job to the owner's other PC (JobHandoff.tsx, docs/job-handoff.md): the icon after Archive, only
  // while a PC can take it; the row's line while it moves, once it moved, or when it couldn't.
  const handoffFor = (group: PromptGroup, key: PromptSection) => {
    if (key === 'archived' || !group.threads.length) return undefined
    const job: HandoffJob = {
      key: group.id,
      title: group.request ? displayTitle(group) : group.threads[0].head.task,
      asked: group.request?.text ?? group.threads[0].head.task,
      submissionId: group.request?.submissionId ?? '',
      runIds: group.threads.flatMap((t) => t.segments.map((s) => s.id))
    }
    return <JobHandoff projectId={project.id} job={job} working={group.threads.some((t) => workingRun(t.head) && !t.head.closing && !t.head.archived)} handoff={jobHandoff} />
  }

  // The PC badge of a job row. A request's id is its job's; a helper carries its request's (submittedRequest), so it reads the
  // same. A job the owner moved to the other PC (job-handoff icon) says so.
  const originBadgeOf = (o: { requestId?: string; helperOf?: string; groupId?: string }) => {
    const moved = o.groupId ? jobHandoff.state.moves.find((m) => m.jobKey === o.groupId && m.phase === 'moved') : undefined
    const origin = jobOrigin({ requestId: o.requestId, helperOf: o.helperOf }, originFacts, moved ? { movedTo: moved.name } : {})
    return origin ? <JobOriginBadge origin={origin} /> : undefined
  }

  // The "CEO mode" badge of a job's row and of its open thread: from the runs' own saved marks (jobShowsCeoBadge), so it
  // is the same after a restart, a restore or a resume. Nothing for a job that isn't in CEO mode.
  const ceoBadgeOf = (runIds: readonly string[], where: 'row' | 'thread' = 'row') => <CeoModeBadge on={jobShowsCeoBadge(runs, runIds)} where={where} />

  // A page of rows, with "Show more".
  const rows = (key: PromptSection, empty?: string) => {
    const items = promptSections[key]
    const limit = limits[key] ?? PAGE
    // The magnifier (ThreadCheckButton.tsx) beside the title, in the sections that are still in progress or waiting to be checked.
    const checkable = sectionCheckable(key)
    return (
      <>
        {items.slice(0, limit).map(group => {
          // One running job: its own row carries Open thread and Archive, in the row's order (threadRowModel.ts).
          const solo = group.threads.length === 1 ? group.threads[0].head : undefined
          const soloRunning = !!solo && workingRun(solo)
          // Archive is always there, in every section (Verified and waiting to be committed too): your
          // click is absolute and never refused (src/shared/ownerArchive.ts). Archived offers Restore.
          const archive = soloRunning && key !== 'archived' ? undefined : archiveButton(group.id, key === 'archived')
          const review = reviewAction(group, key)
          // A request with one task: its Open thread, ✓ and Archive go on that task's own line of labels and
          // buttons (Open thread first, the ✓ and Archive last), so the request has one such line, not two.
          const soloActions = solo && group.request ? {
            lead: soloRunning ? undefined : <button className="text-button thread-action prompt-group-open" data-prompt-focus="open" aria-label={`Open thread ${titleOf(solo)}`}
              onClick={(e) => { e.stopPropagation(); enterThread(solo) }}>{ROW_BUTTON.open}</button>,
            tail: <>{review}{archive}</>,
            handoff: handoffFor(group, key)
          } : undefined
          return group.request ? (
          <PromptGroupRow key={group.id} group={group} progress={recordOn && rowRecords.get(group.id) ? recordProgress(promptProgressById.get(group.id)!, rowRecords.get(group.id)!) : promptProgressById.get(group.id)!} collapsed={!!collapsedPrompts[group.id]}
            jobTimeline={jobTimelineOf(group.id, { requestId: group.request.submissionId, runIds: group.threads.flatMap((t) => t.segments.map((x) => x.id)) }, rowRecords.get(group.id)?.seq)}
            jobFiles={jobFilesOf(rowJobIds({ requestId: group.request.submissionId, runIds: group.threads.map((t) => [...t.segments].reverse().map((x) => x.id)) }))}
            cardWord={recordOn ? 'Waiting for you' : undefined}
            archiveAction={soloActions ? undefined : archive}
            handoffAction={soloActions ? undefined : handoffFor(group, key)}
            originBadge={originBadgeOf({ requestId: group.request.submissionId, groupId: group.id })}
            modeBadge={ceoBadgeOf(group.threads.map(t => t.head.id))}
            openButton={!solo}
            totals={groupTotalsFor(group)}
            reviewAction={soloActions ? undefined : review}
            checkAction={checkable && group.threads.length ? <ThreadCheckButton projectId={project.id} orchestratorRunning={orchestratorRunning} testId="prompt-check"
              target={{ title: displayTitle(group), id: group.threads[0].head.id, ...(group.threads.length > 1 ? { children: group.threads.map(t => ({ title: titleOf(t.head), id: t.head.id })) } : {}) }} /> : undefined}
            timeline={parentBarFor(group)}
            status={groupStatus(group)}
            capped={cappedOf(group)}
            focusMemory={promptFocus}
            onOpenThread={group.threads.length ? () => enterThread(group.threads[0].head) : undefined}
            onOpenCard={(id) => void showAsk(id)}
            onToggle={() => setCollapsedPrompts(c => ({ ...c, [group.id]: !c[group.id] }))}>
            {/* Each child of a group carries its own magnifier too, checking on that child alone (childCheckable). */}
            {group.threads.map(thread => runRow(thread.head, group.threads.length === 1, true, childCheckable(checkable, group.threads.length), group.id, soloActions))}
          </PromptGroupRow>
        ) : key === 'archived' ? archivedRow(group.threads[0].head) : runRow(group.threads[0].head, false, false, checkable, group.id, { handoff: handoffFor(group, key) })
        })}
        {items.length > limit && (
          <button className="text-button show-more" onClick={() => setLimits((l) => ({ ...l, [key]: limit + PAGE * 2 }))}>
            Show more
          </button>
        )}
        {!items.length && empty && <p className="thread-empty">{empty}</p>}
      </>
    )
  }

  const toggle = (key: keyof typeof open) => setOpen((o) => ({ ...o, [key]: !o[key] }))

  const section = (key: keyof typeof open, title: string, count: number, body: React.ReactNode, extra?: React.ReactNode) => (
    <div className="thread-section">
      <div className="thread-section-head">
        <button className="thread-section-header" onClick={() => toggle(key)}>
          <span className="chevron">{open[key] ? '▾' : '▸'}</span>
          {title} <span className="muted">{count}</span>
        </button>
        {extra}
      </div>
      {open[key] && body}
    </div>
  )

  const switchTo = async (run: AgentRun, to: string | null) => {
    setSwitchBusy(true)
    setSwitchError(null)
    try {
      const r = to ? await api.switchWorker(project.id, run.id, to) : await api.cancelWorkerSwitch(project.id, run.id)
      if (!r.ok) setSwitchError({ runId: run.id, text: r.reason || "It couldn't switch workers." })
    } catch {
      setSwitchError({ runId: run.id, text: "It couldn't switch workers." })
    } finally {
      setSwitchBusy(false)
      setSwitchAsk(null)
    }
  }

  // Still going after it ended (a hand-over waiting to be carried on, a resume), unless it is an old hand-over: carried on,
  // replaced, its job stopped, or long ago. That is history, never Working or Stuck (ORCH-32).
  const liveHandover = (run: AgentRun) => stillGoing(run) && !handoverLeftover(run, runs, Date.now())
  // What a thread's row (and the thread view, ThreadView.tsx) shows about it.
  const rowInfo = (run: AgentRun) => {
    const switching = switchView(run, Date.now())
    const isWorking = !run.endedAt || (run.switchTo?.phase === 'handedOver' && !!switching) || liveHandover(run)
    // Not an orchestrator's worker (e.g. an App Studio design edit): no messages to relay, its own session.
    const ownSession = !!run.sessionId || run.worker === 'app-studio'
    // A worker on another usage account than its orchestrator's runs in a session of its own (workerAccount.ts):
    // SendMessage can't reach it, so no messages to it and no worker switch; Stop works.
    const separate = !!run.workerSessionId
    // Every worker of the thread, oldest first (just this one for most threads).
    const group = groupOf.get(run.id)
    const segments = group?.segments ?? [run]
    const review = isWorking ? undefined : reviewOf(run)
    const state = isWorking ? undefined : stateOf(run)
    const hasFiles = !!review && review.uncommitted.length + review.committed.length > 0
    const manual = review?.mark ?? (run.resolved ? 'resolved' : undefined)
    const paused = isWorking && isPaused(run)
    const plan = planOf(run)
    // The thread's QQloop: this worker's, or (a fresh worker that hasn't asked yet) the one it carries on.
    const parentStages = run.submittedRequest && stagesByKey.get(promptKey(run.submittedRequest))
    const qq = parentStages ? undefined : run.qq ?? [...segments].reverse().find((s) => s.qq && s.qqTaskId === run.qqTaskId && (run.qqTaskId || qqFinal(s.qq)))?.qq
    return { switching, isWorking, ownSession, separate, group, segments, review, state, hasFiles, manual, paused, plan, qq }
  }
  // Working now (as rowInfo has it), without the rest of rowInfo: for a group's totals.
  const workingRun = (run: AgentRun) => !run.endedAt || (run.switchTo?.phase === 'handedOver' && !!switchView(run, Date.now())) || liveHandover(run)
  // "Running or stuck?" (src/shared/runStatus.ts): one job's evidence for its status chip. A worker that
  // runs inside the orchestrator's process (hooks) is gone when that process isn't running.
  const statusJob = (run: AgentRun): StatusJob => {
    const isWorking = workingRun(run)
    const insideOrchestrator = !run.sessionId && !run.workerSessionId && !run.codexThreadId && run.worker !== 'app-studio'
    const ended = endKind(run)
    return {
      id: run.id,
      title: run.task,
      evidence: {
        startedAt: run.startedAt,
        ...(lastMove(run) ? { lastAt: lastMove(run) } : {}),
        ...(run.endedAt ? { endedAt: run.endedAt } : {}),
        ...(run.now ? { step: run.now } : {}),
        ...(run.closing && !run.archived ? { closing: true } : {}),
        working: isWorking,
        paused: isWorking && (isPaused(run) || !!run.paused),
        waitingOnYou: !!cardOf(run),
        waitingOnOthers: waitOf(run) !== null,
        // Its heavy step waits for a slot in the computer queue: Waiting, never Quiet or Stuck.
        waitingOnComputer: computerQueue.waiting.some((e) => e.projectId === project.id && e.runId === run.id),
        ...(() => { const place = computerQueue.waiting.find((e) => e.projectId === project.id && e.runId === run.id)?.position; return place ? { computerPlace: place } : {} })(),
        ...(() => { const e = computerQueue.running.find((x) => x.projectId === project.id && x.runId === run.id && !x.leftover); return e ? { computerRunSince: e.startedAt ?? queueNow } : {} })(),
        archived: !!run.archived,
        ...(ended ? { ended } : {}),
        ...(isWorking && !run.endedAt && insideOrchestrator && !orchestratorRunning ? { alive: false } : {}),
        stalled: run.help?.why === 'stalled',
        // The stall watch's zero-token look after a quiet stretch: alive, or what is wrong.
        ...(run.life ? { life: run.life } : {}),
        // A check that found it healthy while quiet: "Checked · healthy" instead of Stuck for a full window.
        ...(run.healthy ? { healthy: run.healthy } : {}),
        // Stage 5 S1: its recorded wait: "Waiting for <what>", never Stuck or "Stopped before finishing".
        ...(heldWait(run) ? { wait: heldWait(run)!.for } : {}),
        // The merge line (MERGE-04): "In the merge line (2nd)", "Merging", "Sent back: <reason>" (src/shared/mergeLine.ts).
        ...mergeLineEvidence(run)
      }
    }
  }
  // One job's row facts (src/shared/threadRowModel.ts): the account it really ran on, its tool calls, usage and time.
  const factsOf = (run: AgentRun, isWorking = workingRun(run), segments: AgentRun[] = groupOf.get(run.id)?.segments ?? [run]): RowFacts => {
    const claudePlan = workerUsesClaudePlan(run)
    const used = claudePlan ? combineUsage(segments.map((s) => usage?.agents[s.id]))?.session : undefined
    const estimate = claudePlan ? runEstimate(run, run.submittedRequest ? sizeByRequest.get(promptKey(run.submittedRequest)) : undefined) : undefined
    return {
      account: runAccountName(run, accountRefs, workerProviderName(run)),
      model: modelPill(run).text,
      steps: segments.reduce((n, s) => n + (s.steps || 0), 0),
      ...(used !== undefined ? { used } : {}),
      ...(estimate !== undefined ? { estimate } : {}),
      startedAt: segments[0]?.startedAt ?? run.startedAt,
      ...(isWorking ? {} : { endedAt: run.endedAt ?? Date.now() })
    }
  }
  // A request of several jobs: their totals in its head line (running: with live time).
  const groupTotalsFor = (group: PromptGroup) => {
    if (group.threads.length < 2) return undefined
    const t = groupTotals(group.threads.map((th) => factsOf(th.head)))
    const kind = t.running ? 'running' : 'completed'
    return (
      <span className="prompt-group-totals" data-test="prompt-totals" data-row-kind={kind} onClick={(e) => e.stopPropagation()}>
        <span className="pill account-pill" data-row-item="account" title={t.accountTitle}>{t.account}</span>
        {t.running && <span className="pill" data-row-item="model" title="The models its jobs run on">{t.model}</span>}
        <span className="pill" data-row-item="steps" title="Tool calls of all its jobs">{plural(t.steps, 'step')}</span>
        <span className="pill usage-pill" data-row-item="usage" title="Its jobs' usage together, in % of the 5-hour session limit">{usageChipText(t, kind)}</span>
        {t.running ? <LiveElapsed since={t.startedAt} title="Since its first job started" />
          : <span className="thread-time" data-row-item="total" title="From its first job's start to its last job's end">{duration((t.endedAt ?? t.startedAt) - t.startedAt)}</span>}
      </span>
    )
  }
  // Comment: the orchestrator's message box, with this thread referenced (nothing is sent).
  const comment = (run: AgentRun) => {
    if (openFull && threadViewNow()?.projectId === project.id) closeThreadView()
    window.dispatchEvent(new CustomEvent('vibedeck:compose', { detail: { projectId: project.id, text: commentDraft(run) } }))
  }
  // Its plan bar, with a handshake where each fresh worker took over and a mark for each review.
  const barFor = (run: AgentRun, info: ReturnType<typeof rowInfo>) =>
    info.plan && (
      <MilestoneBar
        view={info.plan}
        // Really finished (ended by itself, not stopped, failed, blocked or paused): "Task Completed".
        completed={taskCompleted(run, info.plan, info.paused || !!run.paused)}
        // Archived: "Archived", never the count it had then (a stale "Plan 2/5").
        archived={!!run.archived && !info.isWorking}
        hint={activity?.stepHints?.[run.id]}
        // Never ahead of the fill: a handover happened where the job had got to (src/shared/handoverMark.ts).
        markers={keepBehindFill(
          [
            ...(info.group ? handoverMarkers(info.group, (s) => modelPill(s).text, info.plan.nodes.length) : []),
            // Handing over: a faded handshake until the fresh worker starts.
            ...(stillGoing(run) ? [pendingHandoverMarker(run, info.plan.nodes.length, handshakesOf(run))].filter((m) => !!m) : []),
            // Each QQloop review submission: a review icon where the job had got to.
            ...qqReviewMarkers(info.qq, info.plan.nodes.length)
          ],
          info.plan
        )}
      />
    )
  const transcriptOf = (run: AgentRun) => openTranscript(project, run.sessionId || run.workerSessionId ? { sessionId: (run.sessionId || run.workerSessionId)! } : { agentId: run.id })

  const enterThread = (run: AgentRun) => openFull ? openThreadView(project.id, run.id) : setExpanded(expanded === run.id ? null : run.id)
  // The group's status chip: its jobs' (archived ones only when nothing else is on), rolled up; a group
  // still under Working with none of its jobs active says its delivery is being checked.
  const groupStatus = (group: (typeof prompts)[number]) => {
    const heads = countedThreads(group).map((t) => t.head)
    if (!heads.length) return undefined
    const checking = shownSection.get(group.id) === 'working' && !heads.some(workingRun)
    // QQ on and its one check not passed yet: never "Finished" (src/shared/runStatus.ts qqHold).
    const qq = rowQQ(ownSubmission(group)?.stages)
    // Stage 5 S2, on: the row's job record gives the chip (never Stuck, Quiet or Blocked).
    const rec = recordOn ? rowRecords.get(group.id) : null
    return <RunStatusChip projectId={project.id} jobs={heads.map(statusJob)} checking={checking} qq={qq.qq} qqNothing={qq.qqNothing} stoppedBy={qq.stoppedBy} testId="prompt-run-status" record={rec?.chip} tallied />
  }
  // Its review used every round and left problems open: only once every task has finished, and then listed inside the
  // thread, with one line on the row (src/shared/cappedReview.ts).
  const cappedOf = (group: PromptGroup) => cappedReview(group.submission?.stages, countedThreads(group).map((t) => t.head), promptFacts.paused)
  const parentBarFor = (group: (typeof prompts)[number]) => {
    const timeline = promptTimeline(group, promptFacts, run => planOf(run, true))
    const run = group.threads.length === 1 ? group.threads[0].head : undefined
    const info = run ? rowInfo(run) : undefined
    const childView = timeline.childView
    const markers = run && info && childView ? keepBehindFill([
      ...(info.group ? handoverMarkers(info.group, s => modelPill(s).text, childView.nodes.length) : []),
      ...(stillGoing(run) ? [pendingHandoverMarker(run, childView.nodes.length, handshakesOf(run))].filter(m => !!m) : []),
      ...qqReviewMarkers(info.qq, childView.nodes.length)
    ], childView).map(m => ({ ...m, milestone: m.milestone + timeline.childOffset })) : []
    // The request's own shared review lives with the request, not a worker's run (info.qq is empty then):
    // its magnifiers come from the timeline (promptTimeline.ts reviewMarkers).
    const reviews = keepBehindFill(timeline.reviewMarkers, timeline.view)
    // "Task Completed" once every task of the request really finished and its delivery is confirmed (rowTimeline.ts).
    const progress = promptProgressById.get(group.id)
    const completed = groupCompleted({
      view: timeline.view,
      heads: countedThreads(group).map(t => t.head),
      working: group.threads.some(t => workingRun(t.head)),
      paused: !!progress?.paused,
      failed: ownSubmission(group)?.state === 'failed' || progress?.section === 'failed'
    })
    return <MilestoneBar label="Prompt" view={timeline.view} completed={completed} markers={[...markers, ...reviews]} hint={run ? activity?.stepHints?.[run.id] : undefined} />
  }

  // `promptId`: the request group it's shown in (Archive works on whole requests: threads:archivePrompt).
  // `actions`: a one-task request's own Open thread (lead, first) and ✓ / Archive (tail, last) on this row's line.
  // Every row reads top to bottom (promptGroups.css .thread-row): title, status, the timeline on a line of its
  // own across the row's full width, labels and buttons, the time bar. A task in a batch always has a timeline:
  // its plan, or an empty track while it has none (noPlanView), so every task's timeline lines up.
  const runRow = (run: AgentRun, inline = false, inPrompt=false, checkable = false, promptId?: string, actions?: { lead?: React.ReactNode; tail?: React.ReactNode; handoff?: React.ReactNode }) => {
    const rowOwn = rowInfo(run)
    const inBatch = inPrompt && !inline
    const info = inBatch && !rowOwn.plan ? { ...rowOwn, plan: planOf(run, false, true) } : rowOwn
    const { switching, isWorking, ownSession, separate, group, segments, review, state, hasFiles, manual, paused, plan, qq } = info
    const timeline = inline ? null : barFor(run, info) || (inBatch ? <MilestoneBar view={noPlanView(!!run.endedAt)} /> : null)
    const isOpen = !openFull && expanded === run.id
    const viewing = openFull && viewAgent === run.id
    const pill = modelPill(run)
    const spent = { ...usageText(combineUsage(segments.map((s) => usage?.agents[s.id])), usage?.calibration), ...(!workerUsesClaudePlan(run) ? { text: '' } : {}) }
    // Its row's details (src/shared/threadRowModel.ts): the real account, tool calls, usage, time.
    const facts = factsOf(run, isWorking, segments)
    const claudePlan = workerUsesClaudePlan(run)
    const usageChip = (
      <span className={spent.calibrating ? 'pill usage-pill calibrating' : 'pill usage-pill'} data-row-item="usage"
        title={[isWorking ? 'est: a guess from its size on its card, its model and effort; used: measured so far.' : '', spent.title || (claudePlan ? 'Not measured yet.' : 'It runs outside your Claude plan, so it uses none of it.')].filter(Boolean).join('\n')}>
        {usageChipText(facts, isWorking ? 'running' : 'completed')}
      </span>
    )
    // Archive works on whole requests (threads:archivePrompt): a job of several in a request is archived with its request.
    const archiveCell = !inPrompt || inline ? archiveButton(promptId ?? `thread:${group?.id ?? run.id}`)
      : <button className="text-button thread-action" data-row-item="archive" disabled title="Archive moves a whole request: use Archive on its group's row above.">{ROW_BUTTON.archive}</button>
    const canVerify = run.end?.kind !== 'failed' && (state === 'review' || (state === 'waiting' && !!review?.uncommitted.length))
    const canResolve = manual !== 'resolved' && state !== 'done'
    const showSegments = segments.length > 1 && !!segmentsOpen[run.id]
    // Its bar reads "Task Completed": a line that only says "Done" repeats it (rowStatusLine); details stay.
    const completedRow = !isWorking && !!plan && taskCompleted(run, plan, paused || !!run.paused)
    const status = rowStatusLine(reviewText(review), completedRow)
    const job = isWorking ? jobOf(run) : undefined
    const jobLine = paused || job ? jobPausedText(job ?? { phase: 'paused' }) : ''
    // Stage 5 S1: a recorded wait shows what it waits for; never a help card, a count of tries or Try again.
    const held = run.archived ? undefined : heldWait(run)
    // Stage 5 S2 (on): the job record's line for this thread; a job that only waits (or is queued or paused) shows no
    // help card, no tries, no Pending action reason and no Try again.
    const rec = recordOn && !run.archived ? recordOfRun(run) : null
    const holds = recordHolds(rec)
    // A card that names a question shows only while that question is open; one that says it needs a resume only while
    // your own Stop or Pause holds it (threadRecovery.ts cardStands): never a box with nothing behind it.
    const savedCard = run.archived || held || holds ? null : recoveryCard(run.recovery)
    const helpCard = savedCard && cardStands(savedCard, run, askOpen) ? savedCard : null
    // The card a wait for you is linked to (its own, or the orchestrator's decision card for its request).
    const waitCard = cardOf(run) ?? (held?.for.kind === 'you' && held.for.cardId ? { id: held.for.cardId, question: held.for.question } : undefined)
    const retryStep = helpCard && !waitCard && !isPaused(run) && !hides('try-again') ? retryableReviewStep(run, runs) : undefined
    // It only waits for other running work: "Waiting for: <that thread>" (src/shared/dependencyWait.ts).
    const waitInfo = waitOf(run)
    // Pending action: exactly what this thread waits for, in its own voice (src/shared/pendingAction.ts).
    const pending = run.archived ? undefined : childProgressIn(promptId ? allPrompts.find((g) => g.id === promptId)?.submission?.stages : undefined, run, promptFacts)
    const pendingReason = rec ? (rec.own.tab === 'failed' ?{ ...(pending?.reason ?? {}), text: rec.reason } : undefined) : pending?.section === 'failed' ? pending.reason : undefined
    // Inside its request's card (one task): the card already says it, so the task row doesn't say it again (pendingAction.ts).
    const groupShows = inline && promptId ? (recordOn && rowRecords.get(promptId) ? recordProgress(promptProgressById.get(promptId)!, rowRecords.get(promptId)!) : promptProgressById.get(promptId)) : undefined
    const ownReason = pendingReason && !repeatsGroupReason(pendingReason.text, groupShows) ? pendingReason : undefined
    // Archived: a link to the thread that carries it on, else Restore; never Try again.
    const inGroup = promptId ? new Set(allPrompts.find((g) => g.id === promptId)?.threads.flatMap((t) => t.segments.map((s) => s.id)) ?? []) : undefined
    const offer = archivedOffer(run, runs, inGroup ? (r) => inGroup.has(r.id) : undefined)
    const carrier = offer?.kind === 'carried' ? runs.find((r) => r.id === offer.by.id) : undefined
    // Its heavy job in the computer queue: "Running tests · slot 1 of 4 · 6 min" or "Waiting for computer · 1st in line · 3 min".
    const queueEntry = isWorking && !run.archived ? queueEntryOf(computerQueue, project.id, run.id) : undefined
    const queueLine = queueEntry ? rowLine(queueEntry, computerQueue, queueNow) : ''
    return (
      <div
        key={group?.id ?? run.id}
        data-thread={run.id}
        className={`${inline ? 'prompt-group-worker' : 'thread'} thread-row${isOpen ? ' open' : ''}${viewing ? ' viewing' : ''}${plan ? ' has-plan' : ''}${paused ? ' is-paused' : ''}${showSegments ? ' has-segments' : ''}`}
        aria-label={inline ? `Open thread ${titleOf(run)}` : undefined}
        aria-current={viewing ? 'true' : undefined}
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget || !['Enter', ' '].includes(e.key)) return
          e.preventDefault()
          if (openFull) openThreadView(project.id, run.id)
          else setExpanded(isOpen ? null : run.id)
        }}
        // On the desktop a click opens it full size in place of the chat (ThreadView.tsx); the phone view expands it here.
        // Selecting text in the row (a drag that ends in a click) copies it instead (same rule as the card, src/shared/openOnClick.ts).
        onClick={() => {
          if (globalThis.getSelection?.()?.toString().trim()) return
          if (openFull) openThreadView(project.id, run.id)
          else setExpanded(isOpen ? null : run.id)
        }}
        title={run.summary || titleOf(run)}
      >
        <div className="thread-main">
          {!inline && <div className="thread-title">
            {rowCheckable(checkable, !!run.archived, inPrompt) && <ThreadCheckButton projectId={project.id} orchestratorRunning={orchestratorRunning} testId="thread-check" target={{ title: titleOf(run), id: run.id }} />}
            {/* Its own span, so a long title ends in "…" and never pushes the magnifier out of a narrow row. */}
            {!inPrompt && originBadgeOf({ helperOf: run.submittedRequest?.submissionId, groupId: promptId })}
            {!inPrompt && ceoBadgeOf([run.id])}
            <span className="thread-title-text">{titleOf(run)}</span>
            <span className={paused ? 'thread-dot paused' : isWorking && !waitInfo ? 'thread-dot working' : 'thread-dot'} />
          </div>}
          {(!inline || jobLine || waitInfo || holds || queueEntry) && <div className={jobLine ? 'thread-sub job-paused' : queueEntry?.state === 'waiting' ? 'thread-sub cq-wait' : 'thread-sub'} title={queueLine || jobLine || undefined}>{(holds && rec ? rec.reason : '') || jobLine || (waitInfo ? waitLine(waitInfo) : '') || (held ? recordedWaitLine(held.for) : '') || (isWorking ? queueLine || (run.help && !run.endedAt ? `${PENDING_LABEL}: ${run.help.question}` : '') || run.now || (run.endedAt ? (run.end ? endRowText(run.end) : 'Handing over to a fresh worker…') : 'Starting…') : (run.archived && archivedLine(run.archived)) || idleLine(run) || (run.end && endRowText(run.end)) || run.finishedElsewhere?.why || firstLine(run.summary) || (run.endedHow ? END_WHY[run.endedHow] : rowStatusLine('Finished', completedRow)))}</div>}
          {ownReason && !(run.end?.failure === 'blocked' && !jobLine && !waitInfo) && <div className="thread-status thread-pending-reason" data-test="thread-pending-reason">{ownReason.text}</div>}
          {/* Running or stuck? Its status in a word, and Check now (RunStatusChip.tsx). A request's only job shows it on the request's row. */}
          {!inline && <RunStatusChip projectId={project.id} jobs={[statusJob(run)]} record={rec?.chip} />}
          {/* Waiting: the status chip says "Waiting for computer"; running: "Using computer" (both open the queue panel). */}
          {queueEntry?.state === 'running' && <QueueRowChip projectId={project.id} runId={run.id} />}
          {isWorking && <WatchChips projectId={project.id} agentId={run.id} />}
          {switching && <WorkerSwitchStatus view={switching} busy={switchBusy} onCancel={() => void switchTo(run, null)} />}
          {switchAsk?.runId === run.id && (
            <WorkerSwitchConfirm to={switchAsk.to} busy={switchBusy} onYes={() => void switchTo(run, switchAsk.to)} onNo={() => setSwitchAsk(null)} />
          )}
          {switchError?.runId === run.id && (
            <div className="thread-status worker-switch-error" onClick={(e) => e.stopPropagation()}>
              {switchError.text}
            </div>
          )}
          {switchNoteShown(run.switchNote, Date.now()) && <div className="thread-status worker-switch-note">{run.switchNote!.text}</div>}
          {!inline && run.modelNote && (
            <div className="thread-status worker-switch-note" data-test="thread-model-note">
              {run.modelNote}
            </div>
          )}
          {run.routeNote && (
            <div className="thread-status worker-switch-note" data-test="thread-route-note">
              {run.routeNote}
            </div>
          )}
          {/* The job's mode, where you can see it: ask-first is your own choice for this job (src/shared/askFirst.ts, SAFE-29). */}
          {run.askFirst && (
            <div className="thread-status worker-switch-note" data-test="thread-ask-first" title={askFirstTitle(run.askFirst)}>
              <strong>{ASK_FIRST_BADGE}</strong>: {askFirstRow(run.askFirst)}
            </div>
          )}
          {/* Owner-approved admin work: this job's live yes, and Revoke (AdminJobLine.tsx, SAFE-33). */}
          {!inline && <AdminJobLine projectId={project.id} jobId={group?.id ?? run.id} />}
          {run.shutDownNote && run.endedAt && (
            <div className="thread-status worker-switch-note" data-test="thread-shut-down-note">
              {run.shutDownNote}
            </div>
          )}
          {run.deliveryReport?.text && run.endedAt && (
            <div className="thread-status worker-switch-note" data-test="thread-delivery-report">
              {run.deliveryReport.text}
            </div>
          )}
        </div>
        {timeline && <div className="thread-timeline">{timeline}</div>}
        <div className="thread-details">
          {qq &&<QQStage projectId={project.id} run={run} qq={qq} open={isOpen} />}
          {segments.length > 1 && (
            <button
              className="text-button thread-segments-toggle"
              title="This thread was carried on by fresh workers. Show each one."
              aria-expanded={showSegments}
              onClick={(e) => {
                e.stopPropagation()
                setSegmentsOpen((o) => ({ ...o, [run.id]: !o[run.id] }))
              }}
            >
              {segments.length} workers {showSegments ? '▾' : '▸'}
            </button>
          )}
          {showSegments && group && (
            <div className="thread-segments" onClick={(e) => e.stopPropagation()}>
              {segments.map((s, i) => {
                const cost = usage?.agents[s.id]?.cost
                const why = handoverWhy(group, i)
                const pill = modelPill(s)
                return (
                  <div key={s.id} className={i === segments.length - 1 ? 'thread-segment latest' : 'thread-segment'}>
                    <span className="thread-segment-who" title={pill.title}>
                      {pill.text}
                    </span>
                    <span className="thread-segment-when">
                      {clock(s.startedAt)} – {s.endedAt ? clock(s.endedAt) : 'now'}
                    </span>
                    <span className="thread-segment-steps">{plural(s.steps, 'step')}</span>
                    {cost !== undefined && (
                      <span className="thread-segment-cost" title="Estimated at API prices">
                        ≈ ${cost.toFixed(2)}
                      </span>
                    )}
                    <span className="thread-segment-why">{why ? `Handed over: ${why}` : s.endedAt ? 'Finished' : 'Working now'}</span>
                  </div>
                )
              })}
            </div>
          )}
          {/* Waiting on you: the open card it waits on, by the card's own words; a click opens that card. */}
          {waitCard && (
            <button
              className="text-button thread-status asking waiting-card"
              data-test="thread-waiting-card"
              title="Open this card"
              onClick={(e) => {
                e.stopPropagation()
                void showAsk(waitCard.id)
              }}
            >
              {held || rec ? 'Waiting for you' : 'Waiting on you'}: {waitCard.question}
            </button>
          )}
          {status && <div className={`thread-status ${state}`}>{status}</div>}
          {/* Needs help: the orchestrator tries first (threadRecoveryCore.ts); only then the help card. */}
          {!held && !holds && recoveryLine(run.recovery) && <div className="thread-status recovering" data-test="thread-recovering">{recoveryLine(run.recovery)}</div>}
          {helpCard && (
            <div className="thread-help-card" data-test="thread-help-card" onClick={(e) => e.stopPropagation()}>
              <div className="thread-help-stuck">{helpCard.stuck}</div>
              <div className="thread-help-need">{retryStep ? REVIEW_RETRY_HINT : helpCard.help}</div>
              {helpCard.details && (
                <details className="thread-help-details" data-test="thread-help-details">
                  <summary>Details</summary>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{helpCard.details}</div>
                </details>
              )}
              <div className="help-actions">
              {retryStep && <ReviewStepRetry key={run.id} projectId={project.id} runId={run.id} step={retryStep} />}
              <button
                className="text-button thread-action primary"
                data-test="thread-help-action"
                onClick={() => {
                  // Answer opens the exact question or request it waits on (in the chat).
                  if (helpCard.action === 'answer' && helpCard.askId) void showAsk(helpCard.askId)
                  // Your own Pause: Resume carries it on where it left off (as the row's Resume does).
                  else if (helpCard.action === 'resume') void resumeJob(project.id, run.id).catch(() => enterThread(run))
                  // Try again picks it back up; if that can't start, the thread opens so you can reply.
                  else if (helpCard.action === 'tryAgain' && hasGivenUp(run)) void tryAgain(run).then((started) => !started && enterThread(run))
                  else enterThread(run)
                }}
              >
                {helpCard.action === 'tryAgain' && !hasGivenUp(run) ? ACTION_LABEL.reply : actionLabel(helpCard)}
              </button>
              {helpCard.action === 'review' && (
                <SendToOrchestratorButton projectId={project.id} run={run} card={helpCard} report={review?.report || run.summary} orchestratorRunning={orchestratorRunning} testId="thread-help-send" />
              )}
              </div>
            </div>
          )}
        </div>
        {/* The row's labels and buttons: a line of their own under the timeline, right-aligned, wrapping as one group (promptGroups.css .thread-row). */}
        <div className="thread-chips">
        {/* In order (src/shared/threadRowModel.ts ROW_ITEMS). Running: Open thread · account · model + effort ·
            tool calls · usage · live time · Pause · Stop · Archive. Completed: account · tool calls · usage ·
            total time · Mark verified · Comment · Resolved. Then the rest (badges, Git, transcript, Undo). */}
        {isWorking ? (
          <>
            <button className="text-button thread-action" data-row-item="open" data-test="thread-open" title="Open this thread"
              onClick={(e) => { e.stopPropagation(); enterThread(run) }}>{ROW_BUTTON.open}</button>
            {/* Its usage account: the one it really runs on, with a menu to choose one (AccountControl.tsx). */}
            <WorkerAccountPill project={project} run={run} changeable={!run.sessionId && run.worker !== 'app-studio' && !!workerByName(run.worker)} extra={codexAccounts} label={facts.account} />
            {/* The worker: a small menu to switch it while it works (WorkerSwitch.tsx); a plain label otherwise. */}
            <span className="row-item" data-row-item="model">
              <WorkerSwitchPill
                text={pill.text}
                title={pill.title}
                current={switchCurrent(run)}
                pending={run.switchTo?.to}
                roster={roster}
                codex={run.codexModel ? codexSwitchChoices(providerAccounts.find((a) => a.id === run.account)?.models, { model: run.codexModel, effort: run.effort }, modelToggles) : undefined}
                enabled={!run.endedAt && !paused && !ownSession && !separate && !!workerByName(run.worker) && !hides('switch')}
                onPick={(to) => {
                  setSwitchError(null)
                  // Back to the worker it has while a switch waits: the last pick wins, no question needed.
                  if (to === switchCurrent(run)) void switchTo(run, to)
                  else setSwitchAsk({ runId: run.id, to })
                }}
              />
            </span>
            <span className="pill" data-row-item="steps" title="Tool calls so far">{plural(facts.steps, 'step')}</span>
            {usageChip}
            <LiveElapsed since={facts.startedAt} title="Time since it started" />
            {/* Pause / Resume / Stop for just this job (the orchestrator and the other jobs carry on). */}
            <span className="row-item" data-row-item="pause-stop">
              <JobButtons projectId={project.id} run={run} orchestratorRunning={orchestratorRunning || separate} stopOnly={separate && isCodexRun(run)} always
                why={ownSession ? 'This job runs in a session of its own (it wasn’t started by the orchestrator): stop it where it was started.' : undefined} />
            </span>
            {archiveCell}
          </>
        ) : (
          <>
            {actions?.lead}
            <WorkerAccountPill project={project} run={run} changeable={false} extra={codexAccounts} label={facts.account} />
            <span className="pill" data-row-item="steps" title="Tool calls it made">{plural(facts.steps, 'step')}</span>
            {usageChip}
            <span className="thread-time" data-row-item="total" title={run.endedAt ? `Finished ${clock(run.endedAt)} (${ago(run.endedAt)} ago)` : undefined}>{duration((facts.endedAt ?? facts.startedAt) - facts.startedAt)}</span>
            <button
              className="text-button thread-action"
              data-row-item="verify"
              data-test="thread-mark-verified"
              disabled={!canVerify || !!marking[run.id]}
              title={canVerify ? "You've checked its changes (moves it to Verified until they're committed)" : manual === 'verified' ? 'Already verified' : state === 'committed' ? 'Its changes are committed' : 'Nothing to verify: it has no changes waiting for a check'}
              onClick={(e) => {
                e.stopPropagation()
                mark(run, 'verified')
              }}
            >
              {ROW_BUTTON.verify}
            </button>
            <button className="text-button thread-action" data-row-item="comment" data-test="thread-comment"
              title="Write to the orchestrator about this thread (it opens the chat's message box with the thread named; nothing is sent until you send it)"
              onClick={(e) => { e.stopPropagation(); comment(run) }}>{ROW_BUTTON.comment}</button>
            <button
              className="text-button thread-action"
              data-row-item="resolved"
              data-test="thread-mark-resolved"
              disabled={!canVerify || !!marking[run.id]}
              title={canVerify ? 'You’ve dealt with it: it is tidied into Verified (saved, also after a restart)' : manual === 'verified' ? 'Already verified' : 'Nothing to tidy: it has no changes waiting for a check'}
              onClick={(e) => {
                e.stopPropagation()
                mark(run, 'verified')
              }}
            >
              {ROW_BUTTON.resolved}
            </button>
          </>
        )}
        {/* The job's move to the owner's other PC: after Archive, before the small badges (JobHandoff.tsx). */}
        {actions?.handoff}
        <ChromeBadge projectId={project.id} agentId={run.id} />
        <ThreadMessagesPill projectId={project.id} agentId={run.id} />
        <ThreadContext info={contexts[run.id]} working={isWorking} />
        {offer?.kind === 'carried' && carrier && (
          <button className="text-button thread-action" data-test="thread-carried-on" title={`Archived: ${run.archived!.reason}. Open the thread that carries it on.`}
            onClick={e => { e.stopPropagation(); enterThread(carrier) }}>{carriedOnLabel(offer.by.title)}</button>
        )}
        {offer?.kind === 'restore' && carryOnOffered(run) && carryOnButton(run)}
        {offer?.kind === 'restore' && <button className="text-button thread-action" data-test="thread-restore" title={run.archived!.reason} onClick={e => { e.stopPropagation(); restore(run) }}>Restore</button>}
        {/* Any finished thread of its own can be archived, Verified ones too (src/shared/ownerArchive.ts). */}
        {!isWorking && !inPrompt && !run.archived && archiveButton(`thread:${groupOf.get(run.id)?.id ?? run.id}`)}
        {paused && (
          <span className="pill job-paused" title="You paused just this job. The rest of the work carries on.">
            ⏸ Paused
          </span>
        )}
        {/* Ended early (src/shared/workerEnd.ts): stop Evani.App picking it back up, or try again after it gave up. */}
        {!run.archived && run.endedAt && run.end?.kind === 'failed' && !held && !holds && (!hasGivenUp(run) || !!run.workerModelJob && !!run.submittedRequest) && !(helpCard?.action === 'tryAgain' && hasGivenUp(run)) && !hides(hasGivenUp(run) ? 'try-again' : 'stop') && (
          <button
            className={hasGivenUp(run) ? 'text-button thread-action primary' : 'text-button thread-action'}
            data-test={hasGivenUp(run) ? 'thread-try-again' : 'thread-stop-resume'}
            title={hasGivenUp(run) ? 'Pick it back up from where it left off (three more tries)' : "Don't pick it back up: it moves to Archived as stopped on purpose"}
            onClick={(e) => {
              e.stopPropagation()
              if (!hasGivenUp(run)) return void api.threadStopResume(project.id, run.id).catch(() => {})
              void tryAgain(run)
            }}
          >
            {hasGivenUp(run) ? 'Try again' : 'Stop'}
          </button>
        )}
        {tryNote?.runId === run.id && <span className="thread-status" role="status" data-test="thread-try-note">{tryNote.text}</span>}
        {hasFiles && onOpenGit && state !== 'resolved' && (
          <button
            className="text-button thread-action"
            title="Open the Git tab"
            onClick={(e) => {
              e.stopPropagation()
              onOpenGit()
            }}
          >
            Git
          </button>
        )}
        <button
          className="icon-button small"
          title="Open this thread's full transcript"
          onClick={(e) => {
            e.stopPropagation()
            transcriptOf(run)
          }}
        >
          ≡
        </button>
        {/* Marked by you: say so, with a labelled Undo (not a bare ↺ that reads as "refresh"). */}
        {!isWorking && manual && (
          <>
            <span className="thread-status verified" data-test="thread-marked">{manual === 'resolved' ? '✓ Reviewed' : '✓ Verified'}</span>
            <button
              className="text-button thread-action"
              data-test="thread-mark-undo"
              disabled={!!marking[run.id]}
              title={manual === 'resolved' ? 'Undo: reopen it (back to where it stands)' : 'Undo: unverify it (back to Ready for review)'}
              onClick={(e) => {
                e.stopPropagation()
                mark(run, null)
              }}
            >
              ↺ Undo
            </button>
          </>
        )}
        {actions?.tail}
        </div>
        <TimeSplitLine projectId={project.id} runIds={segments.map((s) => s.id)} splits={timeSplits} title={run.task} />
        {/* Stage 5 S6: a job of its own (no request row above it) shows its timeline last, under its labels and time bar;
            a request's tasks share their request row's. */}
        {/* Stage 5b C6: the files its job holds (files.view on), above its timeline. */}
        {!inPrompt && !inline && !run.archived && jobFilesOf(rowJobIds({ runIds: [[...segments].reverse().map((x) => x.id)] }))}
        {!inPrompt && !inline && !run.archived && jobTimelineOf(`thread:${group?.id ?? run.id}`, { runIds: segments.map((x) => x.id) }, rec?.seq)}
        {/* The phone view, opened: its files, report and messages under the row. */}
        {isOpen && hasFiles && (
          <div className="thread-files" onClick={(e) => e.stopPropagation()}>
            {review!.uncommitted.map((f) => (
              <div key={`u:${f}`} title="Not committed yet">
                <span className="thread-file-tag">uncommitted</span> {f}
              </div>
            ))}
            {review!.committed.map((f) => (
              <div key={`c:${f}`} title="In a commit made after this thread started">
                <span className="thread-file-tag committed">committed</span> {f}
              </div>
            ))}
          </div>
        )}
        {isOpen && (review?.report || run.summary) && (
          // The run keeps the report's first 2000 characters; the review has it all when it's longer.
          <ThreadReport projectId={project.id} projectPath={project.path} text={review?.report || run.summary!} truncated={!review?.report && (run.summary?.length ?? 0) >= 2000} replyKey={`thread:${run.id}`} />
        )}
        {/* The box under a thread always works (docs/owner-last-word.md): other accounts and sessions of their own included. */}
        {isOpen && <ThreadMessages project={project} run={run} />}
      </div>
    )
  }

  // An archived thread: why it was tidied, and Restore (back to where it stands).
  const restore = (run: AgentRun) => void api.restoreThread(project.id, run.id).catch(() => {})
  // You stopped it: Carry on brings it out of Archived and it carries on where it left off (src/shared/stopUndo.ts; REPO-25).
  const [carrying, setCarrying] = useState<Record<string, string>>({})
  const carryOn = (run: AgentRun) => {
    setCarrying((c) => ({ ...c, [run.id]: '…' }))
    api.carryOnThread(project.id, run.id).then(
      () => setCarrying(({ [run.id]: _done, ...rest }) => rest),
      (e) => setCarrying((c) => ({ ...c, [run.id]: errorText(e) }))
    )
  }
  const carryOnButton = (run: AgentRun) => {
    const state = carrying[run.id]
    return (
      <>
        <button className="text-button thread-action carry-on" data-test="thread-carry-on" disabled={state === '…'} title="You stopped it. Carry on brings it back from Archived, and it carries on where it left off with everything it knew." onClick={(e) => { e.stopPropagation(); carryOn(run) }}>
          {state === '…' ? 'Starting…' : 'Carry on'}
        </button>
        {state && state !== '…' && <span className="work-error" title={state}>{state}</span>}
      </>
    )
  }
  const archivedRow = (run: AgentRun) => {
    const a = run.archived!
    const pill = modelPill(run)
    const offer = archivedOffer(run, runs)
    const carrier = offer?.kind === 'carried' ? runs.find((r) => r.id === offer.by.id) : undefined
    return (
      <div key={run.id} data-thread={run.id} className="thread archived" title={`${titleOf(run)} (archived: ${a.reason})`}>
        <div className="thread-main">
          <div className="thread-title">{titleOf(run)}</div>
          <div className="thread-sub">{a.reason}</div>
        </div>
        {a.label && <span className="pill archived-label">{a.label}</span>}
        <span className="pill" title={pill.title}>
          {pill.text}
        </span>
        <span className="thread-time" title={`Archived ${clock(a.at)}`}>
          {ago(a.at)}
        </span>
        <button
          className="icon-button small"
          title="Open this thread's full transcript"
          onClick={() => openTranscript(project, run.sessionId || run.workerSessionId ? { sessionId: (run.sessionId || run.workerSessionId)! } : { agentId: run.id })}
        >
          ≡
        </button>
        {carrier && offer?.kind === 'carried' && (
          <button className="text-button thread-action" data-test="thread-carried-on" title="Open the thread that carries it on" onClick={() => enterThread(carrier)}>
            {carriedOnLabel(offer.by.title)}
          </button>
        )}
        {offer?.kind === 'restore' && carryOnOffered(run) && carryOnButton(run)}
        <button className="text-button thread-action" data-test="thread-restore" title="Put it back in the list, where it stands" onClick={() => restore(run)}>
          Restore
        </button>
      </div>
    )
  }
  const tidied = activity?.tidied && Date.now() - activity.tidied.at < TIDIED_SHOWN_MS ? activity.tidied : null

  // The thread open full size (desktop): drawn in the chat side, with what its row works out.
  // Gone from the list (e.g. the project's threads were cleared): back to the chat.
  const viewRun = viewAgent ? groups.find((g) => g.head.id === viewAgent || g.segments.some((s) => s.id === viewAgent))?.head : undefined
  const viewGone = !!viewAgent && !!activity && !viewRun
  useEffect(() => {
    if (viewGone) closeThreadView()
  }, [viewGone])
  // This list draws the view: if it goes (its tab hidden, an error card, another project), so does the view,
  // so the chat is never left behind an empty cover. Gone with its project, the thread comes back with it
  // (threadViewStore.ts).
  useEffect(() => {
    if (!openFull) return
    return () => {
      if (threadViewNow()?.projectId === project.id) closeThreadView({ listGone: true })
    }
  }, [openFull, project.id])
  const threadViewPortal = (() => {
    if (!viewRun || !viewHost) return null
    const info = rowInfo(viewRun)
    const { isWorking, ownSession, separate, segments, review, state, hasFiles, manual, paused, plan, qq } = info
    const actions: ThreadAction[] = [{ key: 'transcript', label: 'Full transcript', title: "Open this thread's full transcript", run: () => transcriptOf(viewRun) }]
    // Stage 5 S2 (on): the pill, and whether it only waits (then no Try again, help card or help request), from its record.
    // (A tab's helper between rounds is read from the run itself: tabHelper.ts.)
    const viewRec = recordOn && !viewRun.archived && !tabWaiting(viewRun) ? recordOfRun(viewRun) : null
    const viewHolds = recordHolds(viewRec)
    if (viewRun.end?.kind !== 'failed' && (state === 'review' || (state === 'waiting' && !!review?.uncommitted.length)))
      actions.push({ key: 'verify', label: 'Mark verified', title: "You've checked its changes (moves it to Verified until they're committed)", run: () => mark(viewRun, 'verified') })
    if (hasFiles && onOpenGit && state !== 'resolved') actions.push({ key: 'git', label: 'Open in Git', title: 'Open the Git tab', run: onOpenGit })
    if (!viewRun.archived && !viewHolds && viewRun.endedAt && viewRun.end?.kind === 'failed' && (!hasGivenUp(viewRun) || !!viewRun.workerModelJob && !!viewRun.submittedRequest))
      actions.push(
        hasGivenUp(viewRun)
          ? { key: 'try-again', label: 'Try again', title: 'Pick it back up from where it left off (three more tries)', run: () => void tryAgain(viewRun) }
          : { key: 'stop', label: 'Stop', title: "Don't pick it back up: it moves to Archived as stopped on purpose", run: () => void api.threadStopResume(project.id, viewRun.id).catch(() => {}) }
      )
    if (!isWorking && manual)
      actions.push({ key: 'unmark', label: manual === 'resolved' ? 'Reopen' : 'Unverify', title: manual === 'resolved' ? 'Back to where it stands' : 'Back to Ready for review', run: () => mark(viewRun, null) })
    if (!isWorking && manual !== 'resolved' && state !== 'done')
      actions.push({ key: 'resolve', label: 'Close it (Resolved)', title: 'Moves it to Resolved, e.g. research with nothing to commit', run: () => mark(viewRun, 'resolved') })
    if (viewRun.archived) {
      const sameRequest = allPrompts.find((g) => g.threads.some((t) => t.segments.some((s) => s.id === viewRun.id)))
      const ids = new Set(sameRequest?.threads.flatMap((t) => t.segments.map((s) => s.id)) ?? [])
      const offer = archivedOffer(viewRun, runs, (r) => ids.has(r.id))
      const carrier = offer?.kind === 'carried' ? runs.find((r) => r.id === offer.by.id) : undefined
      if (offer?.kind === 'carried' && carrier) actions.push({ key: 'carried-on', label: carriedOnLabel(offer.by.title), title: 'Open the thread that carries it on', run: () => enterThread(carrier) })
      else {
        if (carryOnOffered(viewRun)) actions.push({ key: 'carry-on', label: 'Carry on', title: 'You stopped it. Carry on brings it back from Archived, and it carries on where it left off with everything it knew.', run: () => carryOn(viewRun) })
        actions.push({ key: 'restore', label: 'Restore', title: 'Put it back in the list, where it stands', run: () => restore(viewRun) })
      }
    }
    // The thread view's buttons the one table keeps on the PC (S7, the phone page with the switch on): not shown.
    const ACTION_OF: Record<string, JobAction> = { verify: 'mark', unmark: 'mark', resolve: 'mark', 'try-again': 'try-again', stop: 'stop', git: 'compare' }
    const shownActions = actions.filter((a) => !(ACTION_OF[a.key] && hides(ACTION_OF[a.key])))
    // The request it is a task of: a capped review's open problems are listed in its threads (cappedOf).
    const viewRequest = allPrompts.find((g) => !!g.request && g.threads.some((t) => t.segments.some((s) => s.id === viewRun.id)))
    return createPortal(
      <ThreadView
        key={info.group?.id ?? viewRun.id}
        project={project}
        run={viewRun}
        title={titleOf(viewRun)}
        first={segments[0] ?? viewRun}
        working={isWorking}
        status={viewRec && !viewRun.closing ? viewRec.pill : statusLabel({ closing: !!viewRun.closing && !viewRun.archived, working: isWorking, paused, givenUp: hasGivenUp(viewRun), awaiting: waitOf(viewRun) !== null, tabWaiting: tabWaiting(viewRun), tabStalled: tabStalled(viewRun), superseded: superseded.get(viewRun.id) ?? carriedWords(viewRun), state })}
        model={modelPill(viewRun)}
        ceo={jobShowsCeoBadge(runs, [viewRun.id])}
        plan={plan}
        bar={barFor(viewRun, info)}
        qq={qq ? <QQStage projectId={project.id} run={viewRun} qq={qq} open /> : null}
        review={review}
        target={{ working: isWorking, ownSession, separate, archived: !!viewRun.archived }}
        actions={shownActions}
        help={viewHolds ? null : helpOf(viewRun)}
        holds={viewHolds}
        retryStep={!viewHolds && !cardOf(viewRun) && !isPaused(viewRun) && !hides('try-again') ? retryableReviewStep(viewRun, runs) : undefined}
        leftOpen={viewRequest ? cappedOf(viewRequest) : undefined}
        clock={clock}
      />,
      viewHost
    )
  })()


  // Stage 5 S2 (jobs.readers): each view on this tab beside the job record's answer. Shadow: what today shows (the row's
  // section after its 45 s hold, the chip, the thread view's pill, the chat's thread chip) and what the record would
  // show are compared, and the differences go to the main process (fixed labels only; it logs them when they change).
  // On: a waiting job that would show a forbidden word trips the switch off (its own watch). At most every few seconds.
  const readersSent = useRef<{ at: number; key: string }>({ at: 0, key: '' })
  useEffect(() => {
    if (!records || !records.views.length) return
    const now = Date.now()
    if (now - readersSent.current.at < READERS_EVERY_MS) return
    readersSent.current.at = now
    const diffs: ReadersDiff[] = []
    const shownNow: Shown[] = []
    for (const g of prompts) {
      const rec = rowRecords.get(g.id)
      if (!rec) continue
      shownNow.push(rec)
      const today = settledSection.get(g.id)
      if (today) diffs.push(compareView('tab', TAB_CLASS[today], rec, { raw: TAB_CLASS[rawSection(g).section], todayLabel: today }))
      for (const t of g.threads) {
        const head = t.head
        if (head.archived) continue
        const r = recordOfRun(head)
        if (!r) continue
        shownNow.push(r)
        const kind = runStatus({ ...statusJob(head).evidence, now }).kind
        diffs.push(compareView('chip', CHIP_CLASS[kind] ?? 'working', r, { todayLabel: kind }))
        const mention = mentionStatusOf(head, t.segments.map((x) => x.id), allAsks, project.id, now)
        diffs.push(compareView('mention', MENTION_CLASS[mention] ?? 'finished', r, { todayLabel: mention }))
      }
    }
    const views: ReaderView[] = ['tab', 'chip', 'mention']
    if (viewRun && !viewRun.archived) {
      const r = recordOfRun(viewRun)
      if (r) {
        const info = rowInfo(viewRun)
        const pill = statusLabel({ working: info.isWorking, paused: info.paused, givenUp: hasGivenUp(viewRun), awaiting: waitOf(viewRun) !== null, tabWaiting: tabWaiting(viewRun), tabStalled: tabStalled(viewRun), superseded: superseded.get(viewRun.id) ?? carriedWords(viewRun), state: info.state })
        diffs.push(compareView('thread-view', PILL_CLASS(pill.text), r, { todayLabel: pill.text }))
        views.push('thread-view')
      }
    }
    if (recordOn) {
      const bad = shownNow.flatMap(forbiddenShown)
      if (bad.length) void api.jobsWatch?.(project.id, bad).catch(() => {})
    }
    const differ = diffs.filter((d) => d.verdict !== 'agree')
    const key = differ.map((d) => `${d.view}|${d.job}|${d.task ?? ''}|${d.verdict}|${d.today}|${d.record}`).sort().join(',')
    if (key === readersSent.current.key) return
    readersSent.current.key = key
    void api.jobsSeen?.(project.id, { views, diffs: differ }).catch(() => {})
  })

  // The header's status: short on the line, in full on hover.
  const goal = goalOf(project)
  // Stage 5 S2 (on): the header counts what the job record says is working and paused, the record the rows read (CHAT-020).
  const counts = recordOn && records ? headerCounts(records.views) : { active: activeCount, paused: pausedCount }
  const busyNow = orchestratorRunning && (counts.active > 0 || !!activity?.orchestrator?.busy)
  const pausedText = counts.paused ? ` · ${counts.paused} paused` : ''
  const agents = (n: number) => `${n} agent${n > 1 ? 's' : ''}`
  const statusShort = !orchestratorRunning
    ? `Not running${pausedText}`
    : busyNow
      ? `Working${counts.active ? ` · ${agents(counts.active)}` : ''}${pausedText}`
      : `Running · no agents${pausedText}`
  const statusLong = orchestratorRunning
    ? counts.active
      ? `Orchestrator running · ${agents(counts.active)} working${pausedText}`
      : `Orchestrator running${activity?.orchestrator?.busy ? ' and working' : ''} · no agents working right now${pausedText}`
    : `Orchestrator not running.${counts.paused ? ` ${counts.paused} job${counts.paused > 1 ? 's' : ''} paused.` : ''}`

  return (
    <div className="threads">
      {archiveError&&<p className="error-line" role="alert">{archiveError}</p>}
      <TimelineHost projectId={project.id} />
      {threadViewPortal}
      {/* One slim line: the name, a short goal (all of it on hover), and how it's doing.
          The folder, usage, the full goal and the project map are in its ⋯ menu (ConversationMenu.tsx). */}
      <div className="threads-header slim">
        <div className="threads-title-row">
          <h1 title={project.name}>{project.name}</h1>
          {goal && (
            <span className="threads-goal" title={`Goal: ${goal}`}>
              {goal}
            </span>
          )}
          <span className={`threads-status${busyNow ? ' working' : orchestratorRunning ? ' running' : ''}`} title={statusLong} data-test="project-status">
            {statusShort}
          </span>
          <ComputerQueueButton />
          <ThreadsLegend />
          <ProjectMenu project={project} usage={usage?.conversation || usage?.unavailable ? <ConversationUsage usage={usage} /> : undefined} />
        </div>
        {/* The goal editor opens here (from the ⋯ menu, or the sidebar's right-click menu). */}
        <ProjectGoal project={project} onStateChange={onStateChange} editorOnly />
      </div>
      {/* The computer queue's panel (every project's heavy jobs: the computer is shared), opened from its button. */}
      <ComputerQueuePanel />

      {section(
        'waiting',
        recordOn ? RECORD_SECTION_TITLES.waiting : 'Waiting on you',
        waitingOnYouCount(asks, waiting, []) + heldOpenAi.length + promptSections.waiting.length,
        <>
          {heldOpenAi.map((h) => (
            <HeldOpenAiRow key={h.askId} held={h} ago={ago(h.since)} />
          ))}
          {asks.map((r) => (
            <div key={r.id} className="thread waiting" title={`${r.question}\n${r.summary}`}>
              <div className="thread-main">
                <div className="thread-title">{cardThreadLabel(r.thread, 120)}</div>
                <div className="thread-sub">{r.question}</div>
                <div className="thread-status asking">{r.blocking ? 'Paused until you answer' : 'Asked you a question'}</div>
              </div>
              <button className="primary" data-test="ask-answer" title="Show the question in the chat" onClick={() => void showAsk(r.id)}>
                Answer
              </button>
              <span className="thread-time">{ago(r.createdAt)}</span>
            </div>
          ))}
          {waiting.map((w) => (
            <div key={w.id} className="thread waiting">
              <div className="thread-main">
                <div className="thread-title">{w.agentId === 'orchestrator' ? 'Orchestrator' : runs.find((r) => r.id === w.agentId)?.task || 'Agent'}</div>
                <div className="thread-sub" title={w.text}>
                  {w.text}
                </div>
              </div>
              {w.kind === 'blocked' && (
                <>
                  <button
                    title={`Let this project write in ${w.path?.replace(/[\\/][^\\/]*$/, '')}`}
                    onClick={async () => onStateChange(await api.allowWaiting(project.id, w.id))}
                  >
                    Allow folder
                  </button>
                  <button className="icon-button small" title="Dismiss" onClick={() => api.dismissWaiting(project.id, w.id)}>
                    ×
                  </button>
                </>
              )}
              <span className="thread-time">{ago(w.time)}</span>
            </div>
          ))}
          {rows('waiting')}
          {!waiting.length && !promptSections.waiting.length && !asks.length && !heldOpenAi.length && (
            <p className="thread-empty">
              Permission requests, questions and writes blocked outside the project folder show up here.
            </p>
          )}
          {(project.allowedPaths ?? []).length > 0 && (
            <div className="thread-empty">
              Allowed edit folders:{' '}
              {project.allowedPaths!.map((folder) => (
                <span key={folder} className="allowed-path">
                  {folder}
                  <button
                    className="icon-button small"
                    title="Stop allowing this folder"
                    onClick={async () => onStateChange(await api.removeAllowedPath(project.id, folder))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
        </>
      )}

      {section(
        'working',
        'Working',
        promptSections.working.length,
        rows('working', rawTarget?.reply ? 'No agents running. The orchestrator is replying.' : 'No agents running.'),
        // Pause (nothing lost) and Stop (for good, then asks whether to remove what it did), for the orchestrator's
        // reply and its threads: only when there's one of those to act on (or the project is paused: Resume).
        <span className="thread-section-actions" data-tour="work-buttons">
          <WorkButtons projectId={project.id} active={!!target} scope={target ? workTargetText(target) : undefined} compact />
        </span>
      )}

      {/* Threads that only wait for other running work (src/shared/dependencyWait.ts): they carry on by themselves. */}
      {promptSections.awaiting.length > 0 && section('awaiting', 'Waiting', promptSections.awaiting.length, rows('awaiting'))}

      {/* Workers that ended early and couldn't be picked back up (src/shared/workerEnd.ts): Try again. */}
      {promptSections.failed.length > 0 && section('failed', recordOn ? RECORD_SECTION_TITLES.failed : PENDING_LABEL, promptSections.failed.length, rows('failed'))}

      {section(
        'review',
        'Ready for review',
        promptSections.review.length,
        rows(
          'review',
          runs.length
            ? 'Nothing to review.'
            : 'No threads yet. Ask the orchestrator (on the left) for something; each task it hands to an agent appears here.'
        )
      )}

      {section('verified', 'Verified', promptSections.verified.length, rows('verified', 'Threads you\'ve marked verified wait here until their changes are committed.'))}

      {section('committed', 'Committed', promptSections.committed.length, rows('committed', 'Nothing committed yet.'))}

      {section('resolved', 'Resolved', promptSections.resolved.length, rows('resolved'))}

      {(promptSections.archived.length > 0 || tidied) &&
        section(
          'archived',
          'Archived',
          promptSections.archived.length,
          rows('archived', 'Nothing archived.'),
          tidied ? (
            <span className="threads-tidied" data-test="threads-tidied" title={`Leftover threads were tidied automatically ${ago(tidied.at)} ago. Archived ones keep their history; Restore brings one back.`}>
              {tidiedText(tidied.count)}
            </span>
          ) : undefined
        )}
    </div>
  )
}
