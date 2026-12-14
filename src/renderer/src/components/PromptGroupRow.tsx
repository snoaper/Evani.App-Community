import { useHidesOnPhone } from '../phoneJobs'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { FLAG_LABEL, flagSwitch, runningSection, type TaskFlag } from '../../../shared/taskFlagToggle'
import { promptTitle, type PromptGroup, type promptProgress } from '../../../shared/promptGroups'
import { displayTitle, promptDetails, type PromptDetails } from '../../../shared/promptSmartTitle'
import '../promptGroups.css'
import { api } from '../util'
import { OPEN_CONTROL_SELECTOR, shouldOpenOnClick, shouldOpenOnKey } from '../../../shared/openOnClick'
import { QQ_ROUNDS_MIN, QQ_ROUNDS_MAX } from '../../../shared/qqLoop'
import { qqRetryShown } from '../../../shared/promptStages'
import { rootCauseFlagged } from '../../../shared/fiveWhys'
import { stageOn, stageRowTip } from '../../../shared/stageRowTip'
import RequestBoostSwitch from './RequestBoostSwitch'
import type { CappedReview } from '../../../shared/cappedReview'

export interface PromptFocus {
  element: HTMLElement
  groupId: string
  threadId?: string
  key: string
}
const focusKey = (el: HTMLElement) => el.dataset.promptFocus ? `prompt:${el.dataset.promptFocus}` : el.dataset.thread ? `thread:${el.dataset.thread}`
  : JSON.stringify([el.tagName, el.getAttribute('aria-label') || el.title || el.textContent])

// The two parts shown when you point at a thread's title (or tap it on the phone): your own
// words, then, when the prompt engineer was used, its one-line brief title and goal.
function PromptDetailsView({ details }: { details: PromptDetails }) {
  return <>
    {details.split ? <div className="pg-part" data-part="split">
      <div className="pg-text">Started alongside work for another request. Evani.App found no request of its own for it, so it is shown on its own.</div>
    </div> : <div className="pg-part" data-part="asked">
      <div className="pg-label">What you asked</div>
      <div className="pg-text">{details.asked}</div>
    </div>}
    {details.brief && <div className="pg-part" data-part="briefed">
      <div className="pg-label">How it was briefed</div>
      <div className="pg-text pg-brief-title">{details.brief.title}</div>
      {details.brief.goal && <div className="pg-text">{details.brief.goal}</div>}
    </div>}
  </>
}

// Research / QQ on a running task: the indicator is a switch that only turns the stage ON, after the
// dialog says the running job will be interrupted (src/shared/taskFlagToggle.ts). A click asks the main
// process for a one-shot ticket; only Confirm uses it, once. A held Enter key, a double click or a
// second Confirm does nothing more; Cancel, Escape or closing sends nothing.
function FlagSwitch({ group, flag, running }: { group: PromptGroup; flag: TaskFlag; running: boolean }) {
  const stages = group.submission?.stages
  const value = flag === 'qq' ? stages?.qq : stages?.research
  const state = flagSwitch(stages, flag, running)
  const [ask, setAsk] = useState<{ ticket: string; copy: { title: string; body: string; confirm: string; cancel: string } } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const opening = useRef(false), confirming = useRef(false)
  const label = `${FLAG_LABEL[flag]}: ${value}`
  const tone = stageOn(String(value)) ? 'on' : 'off'
  if (!state.show) return <span className="pg-stage" data-stage-state={tone}>{label}</span>
  const projectId = group.request!.projectId
  const open = async () => {
    if (opening.current || ask || !state.enabled) return
    opening.current = true
    setError('')
    try { setAsk(await api.taskFlagPrepare(projectId, group.id, flag)) } catch (e) { setError((e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')) } finally { opening.current = false }
  }
  const cancel = () => {
    if (confirming.current) return
    if (ask) void api.taskFlagCancel(ask.ticket).catch(() => {})
    setAsk(null); setError('')
  }
  const confirm = async () => {
    if (!ask || confirming.current) return
    confirming.current = true
    setBusy(true)
    try {
      const r = await api.taskFlagConfirm(projectId, ask.ticket)
      if (r.ok) { setAsk(null); setError('') } else setError(r.why)
    } catch (e) { setError((e as Error).message) } finally { confirming.current = false; setBusy(false) }
  }
  return <>
    <button type="button" className="text-button pg-flag-switch pg-stage" data-stage-state={tone} data-test={`flag-switch-${flag}`} data-flag-on={state.enabled ? 'false' : 'true'}
      disabled={!state.enabled} title={state.why} aria-label={state.enabled ? `${label}. ${state.why}` : `${label}. ${state.why}`}
      onKeyDown={e => { if (e.repeat) e.preventDefault() }}
      onClick={e => { e.stopPropagation(); void open() }}>{label}</button>
    {!ask && error && <span className="pg-flag-error" role="status">{error}</span>}
    {ask && createPortal(
      <div className="modal-backdrop" data-no-open data-test="flag-confirm-backdrop"
        onClick={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()}
        onKeyDown={e => { e.stopPropagation(); if (e.repeat) { e.preventDefault(); return } if (e.key === 'Escape') cancel() }}>
        <div className="modal pg-flag-confirm" role="alertdialog" aria-modal="true" aria-labelledby={`flag-${flag}-${group.id}-title`} data-test="flag-confirm">
          <h2 id={`flag-${flag}-${group.id}-title`}>{ask.copy.title}</h2>
          <p>{ask.copy.body}</p>
          {error && <p className="pg-flag-error" role="alert">{error}</p>}
          <div className="row end">
            <button type="button" autoFocus disabled={busy} data-test="flag-confirm-cancel" onClick={cancel}>{ask.copy.cancel}</button>
            <button type="button" className="primary" disabled={busy || !!error} data-test="flag-confirm-yes" onClick={() => void confirm()}>{busy ? 'Switching on…' : ask.copy.confirm}</button>
          </div>
        </div>
      </div>, document.body)}
  </>
}

export default function PromptGroupRow({ group, progress, collapsed, onToggle, timeline, onOpenThread, onOpenCard, focusMemory, children, archiveAction, handoffAction, reviewAction, checkAction, originBadge, modeBadge, totals, status, openButton = true, cardWord = 'Waiting on you', jobTimeline, jobFiles, capped }: {
  handoffAction?: ReactNode // a request of several tasks: move it to the owner's other PC, after Archive (JobHandoff.tsx)
  capped?: CappedReview // its review used every round and left problems open, and every task has finished (src/shared/cappedReview.ts)
  jobTimeline?: ReactNode // Stage 5 S6 (jobs.plans on): the job's timeline, every event in plain words (JobTimeline.tsx)
  jobFiles?: ReactNode // Stage 5b C6 (files.view on): the files its job holds (JobFiles.tsx)
  status?: ReactNode // "Running or stuck?": the group's status chip and Check now (RunStatusChip.tsx)
  cardWord?: string // the open card's label: "Waiting for you" once the job record draws the tab (Stage 5 S2)
  archiveAction?:ReactNode
  originBadge?: ReactNode // the PC badge: which PC the job was asked on, while Evani.Link syncs the project (JobOriginBadge.tsx)
  modeBadge?: ReactNode // the "CEO mode" badge of a job started in, or running in, CEO mode (CeoModeBadge.tsx)
  totals?: ReactNode // a group of several jobs: their totals (account, model, tool calls, usage, time; threadRowModel.ts)
  openButton?: boolean // false: its one job's row carries Open thread (and Archive, and the ✓) in its own labels-and-buttons line
  checkAction?: ReactNode // the magnifier left of the title: asks the orchestrator to check the group (ThreadCheckButton.tsx)
  reviewAction?: ReactNode // the group's ✓ (mark every delivered child) or its Undo, ThreadsPanel.tsx
  onOpenCard?: (id: string) => void // the open card it waits on (the notification list's own action)
  group: PromptGroup
  progress: ReturnType<typeof promptProgress>
  collapsed: boolean
  onToggle(): void
  timeline: ReactNode
  onOpenThread?: () => void
  focusMemory?: { current: PromptFocus | null }
  children: ReactNode
}) {
  const id = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const opener = useRef<HTMLButtonElement>(null)
  const root = useRef<HTMLElement>(null)
  // Section changes can remount a prompt (e.g. a second worker arrives after the
  // first delivery). Restore only the same prompt/control if its old DOM went
  // away and focus fell back to the body; never take focus from the user.
  useEffect(() => {
    const before = focusMemory?.current
    if (!before || before.groupId !== group.id || before.element.isConnected || document.activeElement !== document.body) return
    const scope = before.threadId ? [...(root.current?.querySelectorAll<HTMLElement>('[data-thread]') ?? [])].find(el => el.dataset.thread === before.threadId) : root.current
    const target = scope && [scope, ...scope.querySelectorAll<HTMLElement>('button, input, textarea, select, [tabindex]')].find(el => focusKey(el) === before.key)
    if (target?.getClientRects().length) target.focus({ preventScroll: true })
  })
  const text = group.request!.text
  const title = displayTitle(group)
  const smart = !!group.split || title !== promptTitle(text)
  // The first thread's name as its own row shows it (src/shared/threadTitle.ts): a request's only job is named by the request's title.
  const firstName = group.threads.length === 1 ? title : group.threads[0]?.head.task
  const details = promptDetails(group)
  const multiple = group.threads.length > 1
  const chips = !!(totals || (onOpenThread && openButton) || reviewAction || archiveAction || handoffAction)
  const stages = group.submission?.stages
  const rounds = stages?.rounds
  // From the full confirmed message (main sets submission.fiveWhys): the request text is only the owner's words.
  const fiveWhysOn = !!group.submission?.fiveWhys || rootCauseFlagged(group.request!.text)
  const setRounds = (cap: number) => void api.setQQRounds(group.request!.projectId, group.id, cap).catch(() => {})
  // Retry on a shared review that couldn't run (qqAutoReviewCore.ts retry): what happened, in plain words.
  const [qqRetry, setQQRetry] = useState<{ busy?: boolean; text?: string }>({})
  // Stage 5 S7: another review round and its Retry stay on the PC (the one device table): hidden on the phone page with jobs.phone on.
  const hides = useHidesOnPhone()
  // A stale row Evani.App moved out of Pending action keeps its Retry under Archived (promptGroups.ts autoArchived).
  const showQQRetry = qqRetryShown(stages, progress.section === 'failed' || !!progress.autoArchived) && !hides('retry-review')
  // The review moved on (started, passed, blocked again): the last Retry's words are old news.
  useEffect(() => { setQQRetry(r => (r.busy ? r : {})) }, [stages?.qq, stages?.qqAuto])
  const retryQQ = () => {
    setQQRetry({ busy: true })
    api.retrySharedQQ(group.request!.projectId, group.id)
      .then(r => setQQRetry({ text: r?.text }))
      .catch(() => setQQRetry({ text: "The review couldn't be started. Try again in a moment." }))
  }
  const openInfo = (e: { target: EventTarget; currentTarget: EventTarget }) => {
    const el = e.target as HTMLElement
    return {
      onControl: !!el.closest?.(OPEN_CONTROL_SELECTOR),
      inChild: !!el.closest?.('[data-thread], .prompt-group-children, .prompt-group-content'),
      onSelf: e.target === e.currentTarget
    }
  }
  return <section ref={root} className={`prompt-group${multiple ? ' multiple' : ' single'}${onOpenThread ? ' clickable' : ''}${progress.paused ? ' is-paused' : ''}`} data-prompt-group={group.id}
    tabIndex={onOpenThread ? 0 : undefined} aria-label={onOpenThread ? `Open thread ${firstName}` : undefined}
    onClick={onOpenThread ? e => { if (shouldOpenOnClick(openInfo(e), globalThis.getSelection?.()?.toString())) onOpenThread() } : undefined}
    onKeyDown={onOpenThread ? e => { if (shouldOpenOnKey(openInfo(e), e.key)) { e.preventDefault(); onOpenThread() } } : undefined}
    onFocusCapture={e => {
      if (!focusMemory) return
      const element = e.target as HTMLElement
      focusMemory.current = { element, groupId: group.id, threadId: element.closest<HTMLElement>('[data-thread]')?.dataset.thread, key: focusKey(element) }
    }}>
    <div className="prompt-group-head">
      {multiple && <button className="icon-button prompt-group-toggle" data-prompt-focus="toggle" aria-expanded={!collapsed} aria-controls={`${id}-children`} aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${title}`} onClick={onToggle}>{collapsed ? '▸' : '▾'}</button>}
      <RequestBoostSwitch group={group} />
      {checkAction}
      {originBadge}
      {modeBadge}
      <div className={`prompt-group-heading${smart ? ' smart' : ''}`}>
        {/* A long heading stays on one line, cut off with "…"; hovering shows the whole name (title). */}
        <button ref={opener} className={`prompt-group-title${smart ? ' smart' : ''}`} title={smart ? title : undefined} data-prompt-focus="title" aria-haspopup="dialog" onClick={() => {
          // showModal focuses the Close button at the end, which scrolls a long prompt's box to its bottom: start at the top.
          const d = dialog.current
          if (!d) return
          d.showModal()
          d.scrollTop = 0
        }}>{title}</button>
        <div className="prompt-group-original" role="tooltip"><PromptDetailsView details={details} /></div>
      </div>
    </div>
    {group.submission?.stages && <div className="prompt-group-progress" aria-label="Shared prompt stages" data-test="prompt-stage-row" title={stageRowTip(group.submission.stages, fiveWhysOn)}>
      <FlagSwitch group={group} flag="research" running={runningSection(progress.section)} />
      <span className="pg-stage" data-stage-state={stageOn(group.submission.stages.concept) ? 'on' : 'off'}>Concept: {group.submission.stages.concept}</span>
      <span className="pg-stage" data-stage-state={fiveWhysOn ? 'on' : 'off'} data-test="stage-five-whys">5 Whys: {fiveWhysOn ? 'on' : 'off'}</span>
      <FlagSwitch group={group} flag="qq" running={runningSection(progress.section)} />
      {rounds && <span className="qq-cap">
        <span>{rounds.full} of {rounds.cap} rounds</span>
        {!group.submission?.scopeVerified && !hides('retry-review') && <><button className="icon-button" aria-label="Fewer parent review rounds" disabled={stages?.qq === 'reviewing' || rounds.cap <= QQ_ROUNDS_MIN} onClick={() => setRounds(rounds.cap - 1)}>−</button>
        <button className="icon-button" aria-label="More parent review rounds" disabled={stages?.qq === 'reviewing' || rounds.cap >= QQ_ROUNDS_MAX} onClick={() => setRounds(rounds.cap + 1)}>+</button></>}
      </span>}
    </div>}
    <div className="prompt-group-timeline" data-prompt-focus="timeline" tabIndex={onOpenThread ? 0 : undefined}
      aria-label={onOpenThread && !multiple ? 'Open thread timeline' : 'Combined prompt timeline'}
      onKeyDown={e => { if (!multiple && onOpenThread && e.target === e.currentTarget && ['Enter', ' '].includes(e.key)) { e.preventDefault(); onOpenThread() } }}>
      {timeline}
    </div>
    {status && <div className="prompt-group-status" data-test="prompt-status">{status}</div>}
    {stages?.reviewLine && <div className="prompt-group-status" data-test="prompt-review-line" title={stages.notChecked}>{stages.reviewLine}{stages.notChecked ? ` ${stages.notChecked}` : ''}</div>}
    <div className="prompt-group-progress">
      <span>{progress.summary}</span>
    </div>
    {/* Pending action: exactly what the request waits for, one sentence each (src/shared/pendingAction.ts). */}
    {progress.section === 'failed' && progress.reasons.length > 0 && <div className="prompt-group-pending" data-test="prompt-pending-reasons">
      {progress.reasons.map(r => <div key={r.text} className="thread-status thread-pending-reason" data-test="prompt-pending-reason">{r.text}</div>)}
    </div>}
    {/* Its review used every round without passing: one line once every task has finished, nothing while one still
        works. The list itself is inside the thread, and in Next steps (src/shared/cappedReview.ts). */}
    {capped && <div className="prompt-group-pending" data-test="prompt-qq-capped">
      <div className="thread-status thread-pending-reason prompt-qq-capped-line" title={capped.rowLine}>{capped.rowLine}</div>
    </div>}
    {(showQQRetry || qqRetry.text) && <div className="prompt-group-pending" data-test="prompt-qq-retry">
      {showQQRetry && <button className="text-button" data-prompt-focus="qq-retry" disabled={qqRetry.busy} onClick={retryQQ}
        title="Start the shared review of this request again">{qqRetry.busy ? 'Retrying…' : 'Retry'}</button>}
      {qqRetry.text && <span className="thread-status" role="status">{qqRetry.text}</span>}
    </div>}
    {/* Under "Waiting on you" only with an open card: the card's own words, and a click opens it. */}
    {progress.card && onOpenCard && <button className="text-button thread-status asking waiting-card" data-prompt-focus="card" data-test="prompt-waiting-card"
      title="Open this card" onClick={() => onOpenCard(progress.card!.id)}>{cardWord}: {progress.card.question}</button>}
    {/* Its labels and buttons on a line of their own under the timeline, as on every task row
        (title, status, timeline, labels and buttons, time bar). A request with one task hands
        them to that task's row instead (ThreadsPanel.tsx), so they share one line. */}
    {(chips || (progress.paused && multiple) || multiple) && <div className="prompt-group-chips" data-test="prompt-chips">
      {progress.paused && multiple && <span className="pill job-paused" title="Every job in this request is paused.">⏸ Paused</span>}
      {multiple && <span className="prompt-group-count">{group.threads.length} child tasks</span>}
      {totals}
      {onOpenThread && openButton && <button className="text-button prompt-group-open" data-prompt-focus="open" onClick={onOpenThread} aria-label={`Open thread ${firstName}`}>{multiple ? 'Open first thread' : 'Open thread'}</button>}
      {reviewAction}
      {archiveAction}
      {handoffAction}
    </div>}
    {/* Keep the container and keyed worker DOM in place when the second task
        arrives: focused controls, menus and inline history survive the reveal. */}
    <div id={`${id}-children`} className={multiple ? 'prompt-group-children' : 'prompt-group-content'} hidden={multiple && collapsed}>{children}</div>
    {/* Stage 5b C6: the files its job holds, then (Stage 5 S6) the job's timeline (closed until you open it), last: this
        row is one job, its tasks above. */}
    {jobFiles}
    {jobTimeline}
    <dialog ref={dialog} className="prompt-group-dialog" aria-labelledby={`${id}-title`} onClose={() => opener.current?.focus()}>
      <h2 id={`${id}-title`}>{title}</h2>
      <PromptDetailsView details={details} />
      <button onClick={() => dialog.current?.close()}>Close</button>
    </dialog>
  </section>
}
