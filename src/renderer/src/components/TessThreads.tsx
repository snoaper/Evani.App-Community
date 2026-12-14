// EVANI AI's right-hand panel: the project side's Threads, across every project,
// each row labelled with its project. The same sections and buttons as a
// project's Threads tab (ThreadsPanel.tsx):
//   Waiting on you     questions and requests from any project, with Answer
//   Working            every running or paused job, with Pause/Resume and Stop
//                      (and each project's own Pause and Stop)
//   Ready for review   finished threads with changes to check, with Mark verified
// and her Mail tab: EVANI AI's own email accounts (the project Mail tab, filed under TESS_MAIL_SCOPE).
// Open (≡) shows the thread in its own project.

import { Fragment, lazy, Suspense, useCallback, useEffect, useState } from 'react'
import type { AgentRun, AppState, Project, ProjectActivity, ThreadReviews, ThreadState } from '../../../shared/types'
import { api } from '../util'
import { pendingAsks, showAsk, useAsks } from '../askStore'
import { JobButtons, WorkButtons } from './WorkControls'
import { useJobPauses } from '../workStore'
import { closeTess } from '../tessStore'
import { jobPausedText, listWorkTarget, workTarget, workTargetText } from '../../../shared/stopWork'
import { useChatFlags } from '../chatStore'
import { carriedOnIds } from '../../../shared/threadChain'
import { TESS_MAIL_NAME, TESS_MAIL_SCOPE } from '../../../shared/mail'
import { userProjects } from '../../../shared/assistant'
import { cardThreadLabel } from '../../../shared/cardThreadLabel'

// Her Mail tab (like a project's) loads on first use.
const MailPanel = lazy(() => import('./MailPanel'))
const MAIL_SCOPE = { id: TESS_MAIL_SCOPE, name: TESS_MAIL_NAME }

const PAGE = 10

function ago(time: number): string {
  const s = Math.max(0, (Date.now() - time) / 1000)
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}
const firstLine = (text?: string) => (text || '').split('\n').find((l) => l.trim())?.replace(/[#*`]/g, '').trim() || ''

interface Props {
  state: AppState
  activities: Record<string, ProjectActivity>
  running: Set<string> // orchestrators running
  onStateChange: (state: AppState) => void
  bare?: boolean // only the "Every project" list: her view's last tab (ProjectPanel.tsx)
}

export default function TessThreads({ state, activities, running, onStateChange, bare = false }: Props) {
  const [, setTick] = useState(0)
  const [open, setOpen] = useState({ waiting: true, working: true, review: true })
  const [limit, setLimit] = useState(PAGE)
  const [tab, setTab] = useState<'threads' | 'mail'>('threads')
  const [mailOpened, setMailOpened] = useState(false)
  const [reviews, setReviews] = useState<Record<string, ThreadReviews>>({})
  const asks = pendingAsks(useAsks()).filter((r) => r.source !== 'ready')
  const jobPauses = useJobPauses()
  const { busy } = useChatFlags()
  const projects = userProjects(state.projects) // not EVANI AI herself (src/shared/assistant.ts)
  const nameOf = (id: string) => projects.find((p) => p.id === id)?.name ?? 'A removed project'

  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 5000)
    return () => clearInterval(timer)
  }, [])

  // Where each project's finished threads stand (only projects with some to check).
  const finishedKey = projects.map((p) => (activities[p.id]?.runs ?? []).map((r) => `${r.id}:${r.endedAt ?? ''}:${r.resolved ? 1 : 0}`).join(',')).join('|')
  const refresh = useCallback(() => {
    for (const p of projects) {
      if (!(activities[p.id]?.runs ?? []).some((r) => r.endedAt && !r.resolved)) continue
      api
        .getThreadReviews(p.id)
        .then((data) => setReviews((all) => ({ ...all, [p.id]: data })))
        .catch(() => {})
    }
  }, [finishedKey])
  useEffect(() => {
    refresh()
    const timer = setInterval(refresh, 60_000)
    window.addEventListener('vibedeck:thread-marked', refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener('vibedeck:thread-marked', refresh)
    }
  }, [refresh])

  const stateOf = (p: Project, run: AgentRun): ThreadState => reviews[p.id]?.reviews[run.id]?.state ?? (run.resolved ? 'resolved' : 'review')
  const working = projects.map((p) => ({ p, runs: (activities[p.id]?.runs ?? []).filter((r) => !r.endedAt) })).filter((g) => g.runs.length)
  const workingCount = working.reduce((n, g) => n + g.runs.length, 0)
  const forReview = projects
    .flatMap((p) => {
      // A worker carried on by a fresh one isn't up for review: its thread's latest worker is.
      const runs = activities[p.id]?.runs ?? []
      const carried = carriedOnIds(runs)
      return runs.filter((r) => r.endedAt && !carried.has(r.id) && stateOf(p, r) === 'review').map((run) => ({ p, run }))
    })
    .sort((a, b) => (b.run.endedAt ?? 0) - (a.run.endedAt ?? 0))

  // Show a thread in its own project (its Threads tab, the row opened).
  const showThread = async (projectId: string, agentId: string) => {
    closeTess()
    localStorage.setItem('projectTab', 'threads')
    if (projectId !== state.selectedProjectId || state.selectedWebChatId) onStateChange(await api.selectProject(projectId))
    setTimeout(() => window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId, tab: 'threads' } })), 60)
    setTimeout(() => window.dispatchEvent(new CustomEvent('vibedeck:show-thread', { detail: { projectId, agentId } })), 160)
  }

  const section = (key: keyof typeof open, title: string, count: number, body: React.ReactNode) => (
    <div className="thread-section">
      <div className="thread-section-head">
        <button className="thread-section-header" onClick={() => setOpen((o) => ({ ...o, [key]: !o[key] }))}>
          <span className="chevron">{open[key] ? '▾' : '▸'}</span>
          {title} <span className="muted">{count}</span>
        </button>
      </div>
      {open[key] && body}
    </div>
  )

  const projectPill = (p: { id: string; name: string }) => (
    <span className="pill tess-project-pill" title={`In ${p.name}`}>
      {p.name}
    </span>
  )

  const pausedCount = working.reduce((n, g) => n + g.runs.filter((r) => isPaused(r)).length, 0)
  const activeCount = workingCount - pausedCount
  function isPaused(run: AgentRun): boolean {
    return !!run.paused || jobPauses.some((v) => v.agentId === run.id && (v.phase === 'paused' || v.phase === 'resuming'))
  }
  const everyProject = (
          <div className="threads" data-test="tess-every-project">
            <div className="threads-header">
              <div className="threads-title-row">
                <h1>Every project</h1>
              </div>
              <p className="muted">
                {projects.length} project{projects.length === 1 ? '' : 's'} · {activeCount ? `${activeCount} agent${activeCount > 1 ? 's' : ''} working` : 'no agents working'}
                {pausedCount ? ` · ${pausedCount} paused` : ''}
                {asks.length ? ` · ${asks.length} waiting on you` : ''}
              </p>
            </div>

            {section(
              'waiting',
              'Waiting on you',
              asks.length,
              asks.length ? (
                asks.map((r) => (
                  <div key={r.id} className="thread waiting" title={`${r.question}\n${r.summary}`}>
                    <div className="thread-main">
                      <div className="thread-title">{cardThreadLabel(r.thread, 120)}</div>
                      <div className="thread-sub">{r.question}</div>
                      <div className="thread-status asking">{r.blocking ? 'Paused until you answer' : 'Asked you a question'}</div>
                    </div>
                    {projectPill({ id: r.projectId, name: nameOf(r.projectId) })}
                    <button
                      className="primary"
                      title="Show the question in its project's chat"
                      onClick={() => {
                        closeTess()
                        void showAsk(r.id)
                      }}
                    >
                      Answer
                    </button>
                    <span className="thread-time">{ago(r.createdAt)}</span>
                  </div>
                ))
              ) : (
                <p className="thread-empty">Questions and requests from every project show up here.</p>
              )
            )}

            {section(
              'working',
              'Working',
              workingCount,
              working.length ? (
                working.map(({ p, runs }) => {
                  // The project's own Pause and Stop (its orchestrator's reply and every thread), only when they'd act on something.
                  const target = listWorkTarget(workTarget({ connected: running.has(p.id), replying: busy.has(p.id), rows: runs }))
                  return (
                  <Fragment key={p.id}>
                    <div className="tess-group-head">
                      <span className="tess-group-name">{p.name}</span>
                      <WorkButtons projectId={p.id} active={!!target} scope={target ? workTargetText(target) : undefined} compact />
                    </div>
                    {runs.map((run) => {
                      const paused = isPaused(run)
                      const job = jobPauses.find((v) => v.agentId === run.id)
                      return (
                        <div key={run.id} className="thread" title={run.task}>
                          <div className="thread-main">
                            <div className="thread-title">
                              {run.task}
                              <span className={paused ? 'thread-dot paused' : 'thread-dot working'} />
                            </div>
                            <div className={paused || job ? 'thread-sub job-paused' : 'thread-sub'}>
                              {paused || job ? jobPausedText(job ?? { phase: 'paused' }) : run.now || 'Starting…'}
                            </div>
                          </div>
                          <span className="thread-time">{ago(run.startedAt)}</span>
                          <JobButtons projectId={p.id} run={run} orchestratorRunning={running.has(p.id)} />
                          <button className="icon-button small" title="Show this thread in its project" onClick={() => void showThread(p.id, run.id)}>
                            ≡
                          </button>
                        </div>
                      )
                    })}
                  </Fragment>
                  )
                })
              ) : (
                <p className="thread-empty">No agents running in any project.</p>
              )
            )}

            {section(
              'review',
              'Ready for review',
              forReview.length,
              forReview.length ? (
                <>
                  {forReview.slice(0, limit).map(({ p, run }) => (
                    <div key={run.id} className="thread" title={run.summary || run.task}>
                      <div className="thread-main">
                        <div className="thread-title">
                          {run.task}
                          <span className="thread-dot" />
                        </div>
                        <div className="thread-sub">{firstLine(run.summary) || 'Finished'}</div>
                      </div>
                      {projectPill(p)}
                      <span className="thread-time">{ago(run.endedAt!)}</span>
                      <button
                        className="text-button thread-action"
                        title="You've checked its changes (moves it to Verified until they're committed)"
                        onClick={() =>
                          api
                            .markThread(p.id, run.id, 'verified')
                            .then((data) => setReviews((all) => ({ ...all, [p.id]: data })))
                            .catch(() => {})
                        }
                      >
                        Mark verified
                      </button>
                      <button className="icon-button small" title="Show this thread in its project" onClick={() => void showThread(p.id, run.id)}>
                        ≡
                      </button>
                    </div>
                  ))}
                  {forReview.length > limit && (
                    <button className="text-button show-more" onClick={() => setLimit(limit + PAGE * 2)}>
                      Show more
                    </button>
                  )}
                </>
              ) : (
                <p className="thread-empty">Nothing to review in any project.</p>
              )
            )}
          </div>
  )
  // Her view's "Every project" tab: the list alone (the project tab bar is around it).
  if (bare) return everyProject

  return (
    <div className="project-panel tess-side" data-test="tess-threads">
      <div className="tabs">
        <button className={tab === 'threads' ? 'tab active' : 'tab'} onClick={() => setTab('threads')}>
          Threads
        </button>
        <button
          className={tab === 'mail' ? 'tab active' : 'tab'}
          data-test="tess-mail-tab"
          onClick={() => {
            setTab('mail')
            setMailOpened(true)
          }}
        >
          Evani.Mail
        </button>
        <span className="spacer" />
        <span className="muted small ellipsis tabs-path">{tab === 'mail' ? 'EVANI AI’s own mail' : 'Every project'}</span>
      </div>
      <div className="tab-body">
        {mailOpened && (
          <div className="tab-page" hidden={tab !== 'mail'} data-test="tess-mail">
            <Suspense fallback={<p className="muted padded">Loading Evani.Mail…</p>}>
              <MailPanel project={MAIL_SCOPE} visible={tab === 'mail'} />
            </Suspense>
          </div>
        )}
        <div className="tab-page" hidden={tab !== 'threads'}>
          {everyProject}
        </div>
      </div>
    </div>
  )
}
