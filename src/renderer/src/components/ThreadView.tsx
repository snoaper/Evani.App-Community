// A thread opened full size where the orchestrator chat is (src/shared/threadView.ts). ThreadsPanel
// draws it into the chat side through a portal, with what its row already works out (plan bar, review,
// report, QQloop history). Under it the orchestrator chat stays mounted, untouched, so "← Orchestrator"
// (the sidebar), Esc, Alt+Left or the mouse's Back button return to it exactly as it was.
//
// At its bottom, the same message box as the orchestrator chat (ThreadComposer.tsx), sending to this
// thread's agent: a running one reads it at its next step, a finished one is picked back up with it.
// What you sent shows in the thread as your bubbles, and the view stays open. The More menu has the
// full transcript, "Attach to the orchestrator chat" (back to the project's chat with this thread as a
// pinned chip) and the row's actions.

import { useEffect, useRef, useState } from 'react'
import type { AgentRun, Project, ThreadReview } from '../../../shared/types'
import { api } from '../util'
import { useHidesOnPhone } from '../phoneJobs'
import type { TranscriptRef } from '../../../shared/transcript'
import { followThreadConversation, publicThreadMessages, type ThreadConversation } from '../../../shared/threadConversation'
import { breadcrumb, composeBlocked, handedOutLine, isBackKey, isBackMouse, stepsLine, threadPin, type ComposeTarget } from '../../../shared/threadView'
import { closeThreadView } from '../threadViewStore'
import { pinToChat } from '../pinStore'
import { useChat, useChatFlags } from '../chatStore'
import { showAsk, useAsks } from '../askStore'
import { resumeJob } from '../workStore'
import { useModelCatalog, useModelToggles } from '../modelCatalogStore'
import { useModelProviders } from '../modelProviderStore'
import { catalogModelName, findModel, modelOptionLabel } from '../../../shared/modelCatalog'
import { cleanToggles, resolveToggledSelection } from '../../../shared/modelToggles'
import { chatProviderOf } from '../../../shared/projectAccounts'
import type { PlanView } from '../../../shared/milestones'
import { CHECKS_LABEL, HELP_LABEL, HELP_REPLY_HINT, OUTCOME_LABEL, checkText, helpCardLabel, lastCheck, type HelpRequest } from '../../../shared/threadHelp'
import { REQUESTS_LABEL, requestStatusText } from '../../../shared/askOrchestrator'
import { AGENT_MESSAGES_LABEL, agentMessageStatusText } from '../../../shared/agentHub'
import { ACTION_LABEL, actionLabel, cardStands, recoveryCard, recoveryLine, recoveryPending } from '../../../shared/threadRecovery'
import ReviewStepRetry, { REVIEW_RETRY_HINT } from './ReviewStepRetry'
import { heldWait, waitChip } from '../../../shared/jobWaits'
import { hasGivenUp } from '../../../shared/workerEnd'
import { tryAgainOrchestratorMessage } from '../../../shared/archivedThread'
import ThreadComposer, { ThreadSent } from './ThreadComposer'
import CeoModeBadge from './CeoModeBadge'
import ThreadReport from './ThreadReport'
import SendToOrchestratorButton from './SendToOrchestratorButton'
import ThreadMedia from './ThreadMedia'
import GeneratedImage from './GeneratedImage'
import { threadMediaGroups } from '../../../shared/threadMedia'
import { threadTimeline } from '../../../shared/reviewRounds'
import ThreadReviewBox from './ThreadReviewBox'
import type { CappedReview } from '../../../shared/cappedReview'
import '../threadview.css'

export interface ThreadAction {
  key: string
  label: string
  title: string
  run: () => void
}

interface Props {
  retryStep?: number
  project: Project
  run: AgentRun
  title?: string // its one name, as its row in the Threads tab shows it (src/shared/threadTitle.ts); else its task
  first: AgentRun // the thread's first worker (its brief is the task)
  working: boolean
  status: { text: string; tone: string }
  model: { text: string; title: string }
  ceo?: boolean // the job is in CEO mode (from its saved mark, src/shared/jobPermission.ts jobShowsCeoBadge): the "CEO mode" badge
  plan: PlanView | null
  bar: React.ReactNode // the plan bar, as its row draws it
  qq: React.ReactNode // the QQloop stage and what the reviews caught
  review: ThreadReview | undefined
  target: ComposeTarget // who the message box sends to, and whether it can
  actions: ThreadAction[] // the row's own actions (Mark verified, Git, Stop, Try again, …)
  help?: HelpRequest | null // its help request, when it needs one (a stalled or stuck thread)
  holds?: boolean // Stage 5 S2 (jobs.readers on): its job record says it only waits (or is queued or paused): no help card or Try again
  leftOpen?: CappedReview // its request's review used every round and left these open; every task has finished (src/shared/cappedReview.ts)
  clock: (t: number) => string
}

const refOf = (r: AgentRun): TranscriptRef => (r.sessionId || r.workerSessionId ? { sessionId: (r.sessionId || r.workerSessionId)! } : { agentId: r.id })

// The saved public conversation, followed while this worker view is open.
function useConversation(project: Project, run: AgentRun, working: boolean): ThreadConversation {
  const identity = `${project.id}:${run.id}`
  const [state, setState] = useState<{ identity: string; conversation: ThreadConversation }>({ identity, conversation: { rows: [], unavailable: false } })
  useEffect(() => {
    setState({ identity, conversation: { rows: [], unavailable: false } })
    return followThreadConversation(api, project.id, refOf(run), (conversation) => setState({ identity, conversation }), working)
  }, [project.id, run.id, run.sessionId, run.workerSessionId, working])
  return state.identity === identity ? state.conversation : { rows: [], unavailable: false }
}

// The model the orchestrator runs on now ("Opus 5.5", or a model of your own), whatever the provider.
function useOrchestratorModel(project: Project): string {
  const chat = useChat(project.id)
  const catalog = useModelCatalog()
  const toggles = useModelToggles()
  const providers = useModelProviders()
  // Before the chat has started (no model reported yet): the one its model picker shows, from Settings.
  const [chosen, setChosen] = useState<string | undefined>(undefined)
  const running = chat?.model
  useEffect(() => {
    if (running) return
    let live = true
    void api
      .getState()
      .then((s) => live && setChosen(s.settings?.orchestratorModel ?? ''))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [running])
  const own = chatProviderOf(project, providers)
  if (own) return project.chatProviderModel && own.models.includes(project.chatProviderModel) ? project.chatProviderModel : (own.models[0] ?? own.name)
  if (running) return findModel(catalog, running)?.name ?? catalogModelName(running)
  return chosen === undefined ? '' : modelOptionLabel(catalog, resolveToggledSelection(catalog, cleanToggles(catalog, toggles), { model: chosen || undefined }).model)
}

const CHIP_ICON = (
  <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <rect x="3.5" y="3.5" width="9" height="9" rx="2" />
    <path d="M6 1.5v2M10 1.5v2M6 12.5v2M10 12.5v2M1.5 6h2M1.5 10h2M12.5 6h2M12.5 10h2" />
  </svg>
)

const LOGO = (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
    <path d="M5 4l7 8 7-8M12 12v8" />
    <circle cx="5" cy="4" r="2" fill="currentColor" />
    <circle cx="19" cy="4" r="2" fill="currentColor" />
    <circle cx="12" cy="20" r="2" fill="currentColor" />
  </svg>
)

// Something else wants Esc or the keys now: a dialog, a menu or a popup.
const overlayOpen = () => !!document.querySelector('.modal-backdrop, [aria-modal="true"], [role="menu"], .transcript, .tv-more-menu')
const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
// Keys pressed in the project side (the Browser, the Viewer, …) belong to it.
const inProjectSide = (t: EventTarget | null) => t instanceof Element && !!t.closest('.project-side')

export default function ThreadView({ project, run, title: named, first, working, status, model, ceo = false, plan, bar, qq, review, target, actions, help, holds = false, retryStep, leftOpen, clock }: Props) {
  // Stage 5 S7: Try again on one job is the PC's (the one device table): the phone page with jobs.phone on offers Reply.
  const hides = useHidesOnPhone()
  const asks = useAsks()
  const conversation = useConversation(project, run, working)
  const task = conversation.rows.find((row) => row?.kind === 'user' && row.text.trim())
  const orchestratorModel = useOrchestratorModel(project)
  const orchestratorRunning = useChatFlags().running.has(project.id)
  const [more, setMore] = useState(false)
  const [taskFull, setTaskFull] = useState(false)
  const body = useRef<HTMLDivElement>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const moreMenu = useRef<HTMLDivElement>(null)
  const title = named || run.task
  const crumbs = breadcrumb(project.name, title)

  // A new thread opened in the view: start at its top, with the menu shut.
  useEffect(() => {
    body.current?.scrollTo({ top: 0 })
    setMore(false)
    setTaskFull(false)
  }, [run.id])

  // Esc, Alt+Left and the mouse's Back button go back to the orchestrator chat.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (inProjectSide(e.target)) return
      if (!isBackKey(e, { typing: isTyping(e.target), overlayOpen: overlayOpen() })) return
      e.preventDefault()
      closeThreadView()
    }
    const onMouse = (e: MouseEvent) => {
      // Like Esc: a dialog, menu or transcript on top keeps it (the thread stays open under it).
      if (!isBackMouse(e.button) || inProjectSide(e.target) || overlayOpen()) return
      e.preventDefault()
      closeThreadView()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mouseup', onMouse)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mouseup', onMouse)
    }
  }, [])

  // The More menu: its first item gets the focus; it closes on a click elsewhere, or Esc (focus back on More).
  useEffect(() => {
    if (!more) return
    moreMenu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return
      if (e instanceof MouseEvent && (e.target as Element | null)?.closest?.('.tv-more')) return
      e.stopPropagation()
      setMore(false)
      if (e instanceof KeyboardEvent) moreButton.current?.focus()
    }
    window.addEventListener('mousedown', close, true)
    window.addEventListener('keydown', close, true)
    return () => {
      window.removeEventListener('mousedown', close, true)
      window.removeEventListener('keydown', close, true)
    }
  }, [more])

  // Attach to the orchestrator chat: back to it with this thread pinned to it (it goes with your next message).
  const attachToChat = () => {
    const pin = threadPin({
      projectId: project.id,
      agentId: run.id,
      task: run.task,
      worker: run.worker,
      model: model.text,
      status: status.text,
      startedAt: first.startedAt,
      endedAt: working ? undefined : run.endedAt,
      report: review?.report || run.summary
    })
    pinToChat(project.id, pin)
    closeThreadView()
    // Once the chat is live again: its box gets the focus (anything typed in it is kept).
    setTimeout(() => window.dispatchEvent(new CustomEvent('vibedeck:compose', { detail: { projectId: project.id } })), 30)
  }

  // Up, Down, Home and End move between the menu's items.
  const menuKeys = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const items = [...(moreMenu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]
    if (!items.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const at = items.indexOf(document.activeElement as HTMLElement)
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    items[next].focus()
  }

  const menu: ThreadAction[] = [
    ...actions.slice(0, 1),
    { key: 'attach', label: 'Attach to the orchestrator chat', title: "Back to the project's chat with this thread attached: it goes with your next message there", run: attachToChat },
    ...actions.slice(1)
  ]
  // Sent: your message shows at the end of the thread, and the view stays open.
  const sent = () => requestAnimationFrame(() => body.current?.scrollTo({ top: body.current.scrollHeight, behavior: 'smooth' }))
  const report = review?.report || run.summary
  // The help card (only once the orchestrator couldn't sort it out) and its one button.
  // Stage 5 S1: a recorded wait shows what it waits for (and its card); never a help card, tries or Try again.
  const held = run.archived ? undefined : heldWait(run)
  // A card that names a question shows only while that question is open; one that says it needs a resume only while
  // your own Stop or Pause holds it (threadRecovery.ts cardStands): never a box with nothing behind it.
  const savedCard = run.archived || held || holds ? null : recoveryCard(run.recovery)
  const helpCard = savedCard && cardStands(savedCard, run, (id) => asks.some((r) => r.id === id && r.state === 'pending')) ? savedCard : null
  const tryOnPc = helpCard?.action === 'tryAgain' && hides('try-again')
  const toReply = () => {
    const el = body.current?.parentElement?.querySelector<HTMLTextAreaElement>('.tv-foot .tv-compose-field textarea')
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    el?.focus()
  }
  const helpAction = () => {
    // Answer opens the exact question or request it waits on (in the chat).
    if (helpCard?.action === 'answer' && helpCard.askId) return void showAsk(helpCard.askId)
    // Your own Pause: Resume carries it on where it left off; if it can't, the reply box is where to go on.
    if (helpCard?.action === 'resume') return void resumeJob(project.id, run.id).catch(() => toReply())
    // Try again picks it back up; if that can't start, the reply box is where to go on.
    // It also asks the orchestrator to fix it or comment (src/shared/archivedThread.ts): never silently not retried.
    if (helpCard?.action === 'tryAgain' && hasGivenUp(run) && !tryOnPc) {
      const failed = (why?: string) => {
        void api.sendChat(project.id, tryAgainOrchestratorMessage({ title: run.task, id: run.id }, why), [], 'queue', true).catch(() => {})
        toReply()
      }
      return void api.threadTryAgain(project.id, run.id).then((started) => !started && failed(), (e) => failed((e as Error)?.message))
    }
    if (helpCard?.action !== 'review') return toReply()
    body.current?.querySelector('[data-test="thread-view-report"]')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }
  const messages = publicThreadMessages(conversation.rows, report)
  // Pictures, videos and links the agent looked at, made or opened, each where it first came up.
  const media = threadMediaGroups(conversation.rows, messages)
  // Its Visual reviews, each in its own box among the updates, in time order (src/shared/reviewRounds.ts).
  const timeline = threadTimeline(messages, conversation.rows.filter((row) => row?.kind === 'review'), working)
  const replyKey = composeBlocked(target) ? undefined : `thread:${run.id}`
  const files = review ? [...review.uncommitted.map((f) => ({ f, tag: 'uncommitted' })), ...review.committed.map((f) => ({ f, tag: 'committed' }))] : []
  const checklist = plan?.nodes ?? (run.plan?.milestones.map((m) => ({ label: m.label, look: m.state === 'done' ? 'done' : m.state === 'active' ? 'current' : m.state })) ?? [])
  const done = checklist.filter((n) => n.look === 'done').length
  const taskText = task?.text || run.task
  const longTask = taskText.length > 600 || taskText.split('\n').length > 10

  return (
    <div className="thread-view" data-test="thread-view" data-thread-view={run.id} role="region" aria-label={`Thread: ${title}`}>
      <header className="tv-crumbs">
        <button className="tv-home" data-test="thread-view-home" title={`Back to ${project.name}'s main chat`} onClick={() => closeThreadView()}>
          <span className="tv-logo">{LOGO}</span>
          <span className="tv-home-text">{crumbs.home}</span>
        </button>
        {orchestratorModel && (
          <span className="tv-chip" title="The model the orchestrator runs on">
            {CHIP_ICON}
            {orchestratorModel}
          </span>
        )}
        <span className="tv-sep" aria-hidden="true">
          ›
        </span>
        <span className="tv-crumb-title" title={title}>
          {title}
        </span>
        <span className="tv-spacer" />
        <span className="tv-pill">Thread</span>
        <span className={`tv-pill tv-status ${status.tone}`} data-test="thread-view-status">
          {status.text}
        </span>
      </header>

      <div className="tv-body" ref={body}>
        <div className="tv-head">
          <h1 className="tv-title">{title}</h1>
          <span className="tv-chip agent" title={model.title}>
            {CHIP_ICON}
            Agent · {model.text}
          </span>
          <CeoModeBadge on={ceo} where="thread" />
        </div>
        <div className="tv-when">{handedOutLine(project.name, first.startedAt, run.endedAt, working, clock)}</div>
        {bar && (
          <div className="tv-bar">
            {bar}
            {checklist.length > 0 && <span className={done >= checklist.length ? 'tv-steps all' : 'tv-steps'}>{stepsLine(done, checklist.length)}</span>}
          </div>
        )}
        {qq && <div className="tv-qq">{qq}</div>}
        <hr className="tv-rule" />

        <div className="tv-task" data-test="thread-view-task">
          <div className="tv-task-who">The task, from the orchestrator</div>
          <div className={longTask && !taskFull ? 'tv-task-text clipped' : 'tv-task-text'}>{taskText}</div>
          <ThreadMedia projectId={project.id} transcriptKey={conversation.key} items={media.task} where="task" />
          <div className="tv-task-foot">
            {longTask && (
              <button className="text-button" onClick={() => setTaskFull((v) => !v)}>
                {taskFull ? 'Show less' : 'Show all'}
              </button>
            )}
            <span className="tv-task-time">{clock(task?.time || first.startedAt)}</span>
          </div>
        </div>

        {checklist.length > 0 && (
          <ul className="tv-checklist" data-test="thread-view-steps">
            {checklist.map((n, i) => (
              <li key={i} className={`tv-check ${n.look}`}>
                <span className="tv-check-mark" aria-hidden="true">
                  {n.look === 'done' ? '✓' : n.look === 'current' ? '●' : n.look === 'blocked' || n.look === 'stopped' ? '!' : n.look === 'skipped' ? '–' : '○'}
                </span>
                {n.label}
              </li>
            ))}
          </ul>
        )}

        {working && run.now && <div className="tv-now">Now: {run.now}</div>}

        <section className="tv-progress" data-test="thread-view-progress" aria-label="Worker public updates" aria-live="polite" aria-relevant="additions text">
          <ThreadMedia projectId={project.id} transcriptKey={conversation.key} items={media.lead} where="lead" />
          {timeline.map((item) =>
            item.type === 'review' ? (
              <ThreadReviewBox
                key={`review:${item.key}`}
                box={item}
                projectId={project.id}
                projectPath={project.path}
                transcriptKey={conversation.key}
                replyKey={replyKey}
                mediaOf={(index) => media.byMessage.get(index) ?? []}
                clock={clock}
              />
            ) : (
              <article className="tv-update" key={`${item.row.index}:${item.row.id}`}>
                <div className="tv-section-head">Agent · {model.text}{item.row.time > 0 && <span className="tv-report-time">{clock(item.row.time)}</span>}</div>
                <ThreadReport projectId={project.id} projectPath={project.path} text={item.row.text} truncated={item.row.partial} replyKey={replyKey} picturesBelow />
                <ThreadMedia projectId={project.id} transcriptKey={conversation.key} items={media.byMessage.get(item.row.index) ?? []} where="update" />
              </article>
            )
          )}
          {!timeline.length && working && <div className="tv-updates-empty">{conversation.unavailable ? 'Public updates are not available yet.' : 'No public updates yet.'}</div>}
        </section>

        {/* Pictures ChatGPT made in this thread, from their saved files in the project (src/shared/generatedImages.ts). */}
        {(run.generatedImages?.length ?? 0) > 0 && (
          <section className="tv-pictures" data-test="thread-view-pictures" aria-label="Pictures ChatGPT made">
            <div className="tv-section-head">Pictures made</div>
            <div className="gen-images">
              {run.generatedImages!.map((image) => (
                <GeneratedImage key={image.path} projectId={project.id} path={image.path} prompt={image.prompt} where="thread" />
              ))}
            </div>
          </section>
        )}

        {report && (
          <section className="tv-report" data-test="thread-view-report">
            <div className="tv-report-head">
              Report{run.endedAt && <span className="tv-report-time">{clock(run.endedAt)}</span>}
            </div>
            <ThreadReport projectId={project.id} projectPath={project.path} text={report} truncated={!review?.report && (run.summary?.length ?? 0) >= 2000} replyKey={composeBlocked(target) ? undefined : `thread:${run.id}`} />
          </section>
        )}

        {/* Its request's review used every round and left problems open: listed here, in the thread, once every task of
            the request has finished, not on its row (owner, 2026-11-03; src/shared/cappedReview.ts). */}
        {leftOpen && (
          <section className="tv-checks tv-left-open" data-test="thread-view-review-left-open" aria-label={leftOpen.head}>
            <div className="tv-section-head">{leftOpen.head}</div>
            <div className="tv-help-hint">{leftOpen.hint}</div>
            <ul className="tv-check-list">
              {leftOpen.issues.map((l) => (
                <li key={l} className="tv-check-entry" data-test="thread-view-review-issue">
                  {l}
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Needs help: the orchestrator tries first (threadRecoveryCore.ts); only then the help card. */}
        {!held && recoveryLine(run.recovery) && <div className="tv-recovering" data-test="thread-view-recovering">{recoveryLine(run.recovery)}</div>}
        {held && (
          <div className="tv-recovering" data-test="thread-view-waiting">
            {waitChip(held.for).tip}
            {held.for.kind === 'you' && held.for.cardId && <> <button className="text-button" data-test="thread-view-wait-card" onClick={() => void showAsk((held.for as { cardId: string }).cardId)}>Open it</button></>}
          </div>
        )}
        {helpCard && (
          <section className="tv-help" data-test="thread-view-help-card">
            <div className="tv-help-head">{HELP_LABEL}</div>
            <div className="tv-help-question">{helpCard.stuck}</div>
            <div className="tv-help-hint">{retryStep ? REVIEW_RETRY_HINT : helpCard.help}</div>
            {helpCard.details && (
              <details className="tv-help-details" data-test="thread-view-help-details">
                <summary>Details</summary>
                <div style={{ whiteSpace: 'pre-wrap' }}>{helpCard.details}</div>
              </details>
            )}
            <div className="help-actions">
              {retryStep && <ReviewStepRetry key={run.id} projectId={project.id} runId={run.id} step={retryStep} />}
              <button className="text-button thread-action primary" data-test="thread-view-help-action" onClick={helpAction}>
                {helpCard.action === 'tryAgain' && (!hasGivenUp(run) || tryOnPc) ? ACTION_LABEL.reply : actionLabel(helpCard)}
              </button>
              {helpCard.action === 'review' && (
                <SendToOrchestratorButton projectId={project.id} run={run} card={helpCard} report={report} orchestratorRunning={orchestratorRunning} testId="thread-view-help-send" />
              )}
            </div>
          </section>
        )}

        {help && !helpCard && !recoveryPending(run.recovery) && (
          <section className="tv-help" data-test="thread-view-help">
            <div className="tv-help-head">
              {HELP_LABEL}
              <span className="tv-report-time" data-test="thread-view-help-label">{helpCardLabel(help, lastCheck(run))}</span>
            </div>
            <div className="tv-help-question">{help.question}</div>
            <div className="tv-help-hint">{HELP_REPLY_HINT}</div>
          </section>
        )}

        {!!run.checks?.length && (
          <section className="tv-checks" data-test="thread-view-checks" aria-label={CHECKS_LABEL} aria-live="polite" aria-relevant="additions text">
            <div className="tv-section-head">{CHECKS_LABEL}</div>
            <ul className="tv-check-list">
              {run.checks.map((c, i) => (
                <li key={`${c.at}:${i}`} className={`tv-check-entry ${c.outcome}`} data-test="thread-view-check">
                  <span className={`tv-check-outcome ${c.outcome}`}>{OUTCOME_LABEL[c.outcome]}</span>
                  {checkText(c)}
                </li>
              ))}
            </ul>
          </section>
        )}

        {!!run.orchestratorRequests?.length && (
          <section className="tv-checks" data-test="thread-view-orchestrator-requests" aria-label={REQUESTS_LABEL} aria-live="polite" aria-relevant="additions text">
            <div className="tv-section-head">{REQUESTS_LABEL}</div>
            <ul className="tv-check-list">
              {run.orchestratorRequests.map((q) => (
                <li key={q.id} className="tv-check-entry" data-test="thread-view-orchestrator-request">
                  <span className="tv-check-outcome">{requestStatusText({ ...q, waiting: q.waiting && !run.endedAt })}</span>
                  {q.message}
                  {q.answer ? ` Answer: ${q.answer}` : ''}
                </li>
              ))}
            </ul>
          </section>
        )}

        {!!run.agentMessages?.length && (
          <section className="tv-checks" data-test="thread-view-agent-messages" aria-label={AGENT_MESSAGES_LABEL} aria-live="polite" aria-relevant="additions text">
            <div className="tv-section-head">{AGENT_MESSAGES_LABEL}</div>
            <ul className="tv-check-list">
              {run.agentMessages.map((e) => (
                <li key={e.id} className="tv-check-entry" data-test="thread-view-agent-message">
                  <span className="tv-check-outcome">{agentMessageStatusText(e)}</span>
                  {e.text}
                </li>
              ))}
            </ul>
          </section>
        )}

        {files.length > 0 && (
          <section className="tv-files">
            <div className="tv-section-head">Files</div>
            <div className="thread-files">
              {files.map(({ f, tag }) => (
                <div key={`${tag}:${f}`} title={tag === 'committed' ? 'In a commit made after this thread started' : 'Not committed yet'}>
                  <span className={tag === 'committed' ? 'thread-file-tag committed' : 'thread-file-tag'}>{tag}</span> {f}
                </div>
              ))}
            </div>
          </section>
        )}

        <ThreadSent project={project} run={run} clock={clock} />
      </div>

      <footer className="tv-foot">
        <ThreadComposer
          key={run.id}
          project={project}
          run={run}
          target={target}
          model={model.text}
          onSent={sent}
          more={
            <div className="tv-more">
              <button ref={moreButton} className="tv-more-button" data-test="thread-view-more" aria-haspopup="menu" aria-expanded={more} onClick={() => setMore((v) => !v)} title="More for this thread">
                More ▾
              </button>
              {more && (
                <div ref={moreMenu} className="tv-more-menu" role="menu" data-test="thread-view-menu" aria-label="More for this thread" onKeyDown={menuKeys}>
                  {menu.map((a) => (
                    <button
                      key={a.key}
                      role="menuitem"
                      tabIndex={-1}
                      data-action={a.key}
                      title={a.title}
                      onClick={() => {
                        setMore(false)
                        a.run()
                      }}
                    >
                      {a.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          }
        />
      </footer>
    </div>
  )
}
