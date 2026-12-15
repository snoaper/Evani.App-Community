// The thread view's message box (ThreadView.tsx): the same box as the orchestrator chat (ChatPanel.tsx),
// with the same look and parts (pictures by +, paste or drop, files dropped by their path, "@" for a
// project, Reply quotes, the microphone, Queue and the round Send button), but it sends to this
// thread's agent directly; the orchestrator gets notes on its next turn (queue.ts):
//   running agent    Enter steers it (it reads it at its next step); Ctrl+Enter queues it for when it's done
//   finished agent   Enter picks the thread back up with it
// Your own messages: no pause holds them. Left out, because they belong to the orchestrator chat: its
// permission mode, the prompt engineer, pinned chips, Pause and Stop, and its model and effort. One mode is this job's
// own: CEO mode for this one running job (JobModeSelect below; OWN-13, the owner's per-job CEO mode).
//
// ThreadSent draws what you sent to this agent in the thread, as your bubbles, with how far each has got.

import { useEffect, useMemo, useRef, useState } from 'react'
import type { AgentRun, Project, SendMode } from '../../../shared/types'
import { api, errorText } from '../util'
import { autoGrow } from '../autoGrow'
import { useQueue } from '../queueStore'
import { sendModeFor } from './QueuedMessages'
import DictationButton from './DictationButton'
import ReplyChips from './ReplyChips'
import MentionField from './MentionField'
import { restoreReplyQuotes, takeReplyQuotes, useFocusOnReply } from '../replyStore'
import { quoteImages, withQuotes } from '../../../shared/replyQuote'
import { withMentionNotes, type MentionPick, type MentionProject } from '../../../shared/mentions'
import { useMentionThreads } from '../useMentionThreads'
import { userProjects } from '../../../shared/assistant'
import { picturesLabel } from '../../../shared/imageAttach'
import { useImageAttach } from '../useImageAttach'
import { AttachError, DropHint, ImagePickButton, ImageThumbs } from './ImageAttach'
import { withReferences } from '../../../shared/attachRule'
import { FOLLOW_UP_LABEL, FOLLOW_UP_TITLE, composeBlocked, composeMeta, composeMode, composePlaceholder, restoreDraft, sentProblem, type ComposeTarget } from '../../../shared/threadView'
import { onPhone } from '../onPhone'
import { stateLabel, stateTitle } from './ThreadMessages'
import { SendPlaneIcon } from './ComposerSendIcons'
import { CEO_MODE, JOB_CEO_OPTION, JOB_MODE_TITLE, jobModeName } from '../../../shared/ceoMode'
import type { JobModeView } from '../../../shared/jobPermission'

// Unsent text per thread, kept while the app runs (closing and reopening the view keeps it).
const drafts = new Map<string, string>()

// Every project, for "@" (as the orchestrator box offers them).
function useMentionable(): MentionProject[] {
  const [list, setList] = useState<MentionProject[]>([])
  useEffect(() => {
    let live = true
    void api
      .getState()
      .then((s) => live && setList(userProjects(s.projects ?? []).map((p) => ({ id: p.id, name: p.name, path: p.path }))))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])
  return list
}

interface Props {
  project: Project
  run: AgentRun
  target: ComposeTarget
  model: string // the agent's model, for the line under the box
  more: React.ReactNode // the thread's More menu, at the end of that line
  onSent: () => void
}

export default function ThreadComposer({ project, run, target, model, more, onSent }: Props) {
  const queue = useQueue(project.id)
  const input = useRef<HTMLTextAreaElement>(null)
  const [draft, setDraftState] = useState(() => drafts.get(run.id) ?? '')
  const setDraft = (text: string) => {
    drafts.set(run.id, text)
    setDraftState(text)
  }
  const [error, setError] = useState('')
  const blocked = composeBlocked(target)
  const mentionable = useMentionable()
  const mentionableThreads = useMentionThreads(project.id, project.path) // this project's threads, by the name the Threads tab shows, for "@"
  const mentionPicks = useRef<MentionPick[]>([]) // the threads picked from the "@" list, by id (MentionField.tsx)
  // Reply on a part of this thread's report quotes it here (replyStore.ts); the box takes the focus.
  const replyKey = `thread:${run.id}`
  useFocusOnReply(replyKey, input)
  // Any file can be attached: small pictures go in the message, everything else is linked by its path (shared/attachRule.ts).
  const attach = useImageAttach({ disabled: blocked ?? undefined, references: true })
  const hasDraft = !!draft.trim() || attach.images.length > 0 || attach.refs.length > 0

  // Grow the box with its text, up to a limit (as the orchestrator's does).
  useEffect(() => {
    const el = input.current
    if (!el) return
    autoGrow(el)
  }, [draft])

  const send = async (mode: SendMode) => {
    if (blocked || !hasDraft) return
    if (attach.adding) return setError('Still adding your pictures; send again in a moment.')
    const quotes = takeReplyQuotes(replyKey)
    const typed = draft
    const kept = attach.images
    const keptLinks = attach.snapshotRefs()
    const pictures = attach.payload()
    const body = typed.trim() ? typed : pictures.length ? `(${picturesLabel(pictures.length)} attached)` : ''
    const text = withMentionNotes(withQuotes(quotes, withReferences(body, keptLinks)), mentionable, mentionableThreads, typed, mentionPicks.current)
    const images = [...pictures, ...quoteImages(quotes)]
    setDraft('')
    setError('')
    attach.clear()
    try {
      await api.sendToThread(project.id, run.id, text, mode, images, true) // typed here: the owner's own words
      onSent()
    } catch (e) {
      // Never lose what you typed: it goes back in the box, ahead of anything typed since.
      setDraft(restoreDraft(typed, drafts.get(run.id) ?? ''))
      attach.addAttachments(kept)
      attach.addLinked(keptLinks)
      restoreReplyQuotes(replyKey, quotes)
      setError(errorText(e))
    }
  }

  const working = target.working
  return (
    <div className={`composer-wrap tv-composer-wrap${attach.drop.over ? ' drop-over' : ''}`} data-test="thread-view-composer" {...attach.drop.props}>
      <DropHint attach={attach} />
      {error && <div className="error-line">{error}</div>}
      {blocked && (
        <div className="tv-compose-blocked" data-test="thread-view-compose-blocked" role="note">
          {blocked}
        </div>
      )}
      <div className={`composer${blocked ? ' is-blocked' : ''}`}>
        <ReplyChips threadKey={replyKey} />
        <ImageThumbs attach={attach} />
        <AttachError attach={attach} />
        <fieldset className="tv-compose-field" disabled={!!blocked}>
          <MentionField
            inputRef={input}
            projects={mentionable}
            threads={mentionableThreads}
            picksRef={mentionPicks}
            currentId={project.id}
            placeholder={composePlaceholder(target)}
            value={draft}
            onValueChange={setDraft}
            onKeyDown={(e) => {
              const how = sendModeFor(e)
              if (how) {
                e.preventDefault()
                // A finished agent has nothing to wait for: Ctrl+Enter picks it back up too.
                void send(composeMode(target.working, how === 'queue' ? 'queue' : 'send'))
              }
            }}
            onPaste={attach.onPaste}
          />
        </fieldset>
        <div className="composer-bar">
          <ImagePickButton attach={attach} />
          <JobModeSelect projectId={project.id} run={run} onError={setError} />
          {working && hasDraft && !blocked && (
            <button className="queue-button" title="Queue: it goes to the agent when it finishes, picking it back up (Ctrl+Enter)" onClick={() => void send(composeMode(working, 'queue'))}>
              Queue
            </button>
          )}
          {!blocked && <DictationButton className="composer-mic" target={input} projectId={project.id} onChange={setDraft} />}
          <span className="spacer" />
          <div className="primary-action is-send" data-mode="send">
            <button
              className="pa-layer pa-send send"
              data-test="thread-view-send"
              title={blocked ?? (working ? 'Steer: send it to the agent now; it reads it at its next step, without stopping (Enter)' : 'Send: it picks the thread back up (Enter)')}
              aria-label={working ? 'Steer' : 'Send'}
              disabled={!!blocked || !hasDraft}
              onClick={() => void send(composeMode(working, 'send'))}
            >
              <SendPlaneIcon />
            </button>
          </div>
        </div>
      </div>
      <div className="composer-meta tv-compose-meta">
        <span className="tv-compose-to" title={queue?.held && !queue.yoursGo ? 'A pause holds messages for a moment; yours go as soon as it lets them' : undefined}>
          {composeMeta(working, model, !!blocked)}
        </span>
        <span className="spacer" />
        {more}
      </div>
    </div>
  )
}

// What you sent to this agent, as your bubbles (newest last), with how far each has got.
export function ThreadSent({ project, run, clock }: { project: Project; run: AgentRun; clock: (t: number) => string }) {
  const queue = useQueue(project.id)
  const held = queue?.held ? queue : null
  const mine = useMemo(() => (queue?.threads ?? []).filter((m) => m.agentId === run.id), [queue, run.id])
  const [error, setError] = useState('')
  if (!mine.length) return null
  return (
    <section className="tv-sent" data-test="thread-view-sent" aria-label="Your messages to this agent">
      {mine.map((m) => (
        <div key={m.id} className="tv-task tv-you" data-test="thread-view-sent-message" data-state={m.state}>
          {/* Only your own words say "You": Evani.App's notices to this helper (a card restate, a check) say so. */}
          <div className="tv-task-who">{m.owner || m.byYou ? 'You' : 'Evani.App'}{m.mode === 'queue' && m.state === 'queued' ? ', for when it’s done' : ''}</div>
          <div className="tv-task-text">
            {m.text}
            {m.images?.length || m.pictures ? <span className="muted"> · {picturesLabel(m.images?.length || m.pictures || 0)}</span> : null}
          </div>
          <div className="tv-task-foot">
            <span className={`pill thread-msg-pill ${m.state === 'queued' ? 'queued' : m.state === 'delivered' ? 'delivered' : 'sent'}`} title={stateTitle(m, held)}>
              {stateLabel(m, held)}
            </span>
            {m.state === 'queued' && (
              <button className="text-button" title={m.receipt ? 'Hide this message. Work already started can continue.' : 'Cancel this message'} onClick={() => api.removeThreadMessage(project.id, m.id).catch((e) => setError(errorText(e)))}>
                {m.receipt ? 'Dismiss' : 'Cancel'}
              </button>
            )}
            {m.deliveryError && m.state === 'queued' && (
              <button className="text-button" title={m.deliveryError} onClick={() => api.retryThreadMessage(project.id, m.id).catch((e) => setError(errorText(e)))}>
                Retry
              </button>
            )}
            {sentProblem(m, !onPhone())?.followUp && (
              <button className="text-button" data-test="thread-view-follow-up" title={FOLLOW_UP_TITLE} onClick={() => api.retryThreadMessage(project.id, m.id, true).catch((e) => setError(errorText(e)))}>
                {FOLLOW_UP_LABEL}
              </button>
            )}
            <span className="tv-task-time">{clock(m.createdAt)}</span>
          </div>
          {/* Why it couldn't pick the helper back up, in view (never only a tooltip): a reply never fails silently. */}
          {sentProblem(m) && (
            <div className="error-line tv-sent-problem" data-test="thread-view-sent-problem" role="alert">
              {sentProblem(m)!.text}
            </div>
          )}
        </div>
      ))}
      {error && <div className="error-line">{error}</div>}
    </section>
  )
}

// This running job's own mode: CEO mode for it alone, switched on or off from its next step (jobCeoSwitch.ts). Shown
// only while it runs and can be switched (not an ask-first job, nor one whose mode can't be read).
function JobModeSelect({ projectId, run, onError }: { projectId: string; run: AgentRun; onError: (message: string) => void }) {
  const [view, setView] = useState<JobModeView | null>(null)
  const [busy, setBusy] = useState(false)
  const markKey = JSON.stringify(run.permission ?? null) + String(!!run.askFirst) + String(run.endedAt ?? '')
  useEffect(() => {
    let live = true
    // A window without the call (an older stand-in) shows no menu rather than failing.
    void Promise.resolve()
      .then(() => api.getJobCeo(projectId, run.id))
      .then((v) => live && setView(v))
      .catch(() => live && setView(null))
    return () => {
      live = false
    }
  }, [projectId, run.id, markKey])
  if (!view || run.endedAt || view.refusal) return null
  const on = view.ceo === 'on'
  return (
    <select
      className="bare-select perm-select tv-job-mode"
      data-test="thread-job-mode"
      data-ceo={on ? 'on' : undefined}
      aria-label="This job’s permission mode"
      title={JOB_MODE_TITLE}
      disabled={busy}
      value={on ? CEO_MODE : 'own'}
      onChange={(e) => {
        const want = e.target.value === CEO_MODE
        if (want === on) return
        setBusy(true)
        void api
          .setJobCeo(projectId, run.id, want)
          .then((v) => setView(v))
          .catch((err) => onError(errorText(err)))
          .finally(() => setBusy(false))
      }}
    >
      <option value="own">{jobModeName(on ? 'bypassPermissions' : view.mode)}</option>
      <option value={CEO_MODE}>{JOB_CEO_OPTION}</option>
    </select>
  )
}
