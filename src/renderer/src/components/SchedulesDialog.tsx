// The Schedules window: every schedule (or one project's), when each runs
// next, how its last run went (with a link to the conversation and threads it
// created), Run now / Edit / Pause / Delete, and each schedule's run history.
// Opened from the sidebar, the project side (ScheduleBadge), the composer's
// ⏰ button and Next steps. Mounted once, in App.

import { useEffect, useState } from 'react'
import type { Project, Schedule, ScheduleInput, ScheduleRun, SchedulesView } from '../../../shared/types'
import { describeTrigger, formatWhen, madeByLabel } from '../../../shared/schedule'
import { api, errorText } from '../util'
import { openTranscript } from '../transcriptStore'
import {
  closeSchedules,
  editSchedule,
  newScheduleDraft,
  openSchedules,
  setScheduleFilter,
  setSchedules,
  useScheduleDialog,
  useSchedules
} from '../scheduleStore'
import ScheduleEditor from './ScheduleEditor'
import './schedules.css'

const STATE_LABEL: Record<ScheduleRun['state'], string> = {
  ask: 'missed: run or skip?',
  waiting: 'waiting',
  queued: 'queued',
  running: 'running',
  done: 'done',
  skipped: 'skipped',
  missed: 'missed',
  failed: 'failed',
  stopped: 'stopped'
}

const CAUSE_LABEL: Record<ScheduleRun['cause'], string> = {
  time: 'on time',
  reset: 'after a reset',
  usage: 'usage was low',
  after: 'after something finished',
  manual: 'Run now',
  missed: 'missed run'
}

function duration(ms: number): string {
  const m = Math.round(ms / 60000)
  if (m < 1) return '<1 min'
  if (m < 60) return `${m} min`
  return `${Math.floor(m / 60)}h ${pad2(m % 60)}m`
}
const pad2 = (n: number) => String(n).padStart(2, '0')

function usageLine(run: ScheduleRun): string {
  const u = run.usage
  if (!u) return ''
  const parts = [
    u.cost !== undefined && `$${u.cost.toFixed(2)}`,
    u.session !== undefined && `~${u.session.toFixed(1)}% session`,
    u.week !== undefined && `~${u.week.toFixed(2)}% week`,
    u.tokens !== undefined && `${(u.tokens / 1000).toFixed(0)}k tokens`
  ].filter(Boolean)
  const before = u.planBefore?.session
  const after = u.planAfter?.session
  if (before !== undefined && after !== undefined) parts.push(`plan session ${Math.round(before)}% → ${Math.round(after)}%`)
  return parts.join(' · ')
}

// "Next" column: the next due time, or what the schedule is waiting for.
function nextText(s: Schedule, active: ScheduleRun | undefined, now: number): string {
  if (active?.state === 'running') return 'Running now'
  if (active?.state === 'queued') return 'Queued in the chat'
  if (active?.state === 'waiting') return active.reason ?? 'Waiting'
  if (active?.state === 'ask') return 'Missed: run or skip?'
  if (!s.enabled) return 'Paused'
  if (s.nextRunAt !== undefined) return formatWhen(s.nextRunAt, now)
  switch (s.trigger.kind) {
    case 'once':
      return 'Done (one-off)'
    case 'reset':
      return 'At the next known reset'
    case 'below':
      return 'When usage drops'
    case 'after':
      return 'When it happens'
    default:
      return '—'
  }
}

interface RowProps {
  schedule: Schedule
  runs: ScheduleRun[]
  project: Project | undefined
  showProject: boolean
  view: SchedulesView
  names: Parameters<typeof describeTrigger>[1]
  onView: (next: SchedulesView) => void
  onError: (text: string) => void
}

function ScheduleRow({ schedule: s, runs, project, showProject, view, names, onView, onError }: RowProps) {
  const [open, setOpen] = useState(false)
  const active = runs.find((r) => ['ask', 'waiting', 'queued', 'running'].includes(r.state))
  const last = runs.find((r) => !['ask', 'waiting', 'queued', 'running'].includes(r.state))
  const act = async (fn: () => Promise<SchedulesView>) => {
    onError('')
    try {
      onView(await fn())
    } catch (e) {
      onError(errorText(e))
    }
  }
  const openRun = (run: ScheduleRun, agentId?: string) => {
    if (project) openTranscript(project, { sessionId: run.sessionId, agentId })
  }

  return (
    <div className={['sched-row', open && 'open', !s.enabled && 'paused'].filter(Boolean).join(' ')}>
      <div className="sched-head" onClick={() => setOpen(!open)}>
        <span className="chevron">{open ? '▾' : '▸'}</span>
        <span className={`sched-dot${active?.state === 'running' ? ' running' : s.enabled ? ' on' : ''}`} />
        <div className="thread-main">
          <div className="sched-name">
            {s.name}
            {showProject && <span className="pill">{project?.name ?? 'removed project'}</span>}
            {s.runWhenClosed && (
              <span className="pill" title="Opens Evani.App with Windows Task Scheduler if it's closed">
                wakes Evani.App
              </span>
            )}
          </div>
          <div className="thread-sub" title={s.madeBy ? `Made by ${madeByLabel(s.madeBy)} (thread ${s.madeBy.runId})` : undefined}>
            {describeTrigger(s.trigger, names)}
            {s.madeBy && ` · made by ${madeByLabel(s.madeBy)}`}
          </div>
        </div>
        <div className="sched-when">
          <div className="small" title={s.nextRunAt ? new Date(s.nextRunAt).toLocaleString() : undefined}>
            {nextText(s, active, view.now)}
          </div>
          {last && (
            <div className="small muted">
              Last: <span className={`sched-state ${last.state}`}>{STATE_LABEL[last.state]}</span>{' '}
              {formatWhen(last.startedAt ?? last.createdAt, view.now)}
              {last.sessionId && project && (
                <>
                  {' · '}
                  <button
                    className="link-button"
                    title="The orchestrator conversation this run went to"
                    onClick={(e) => {
                      e.stopPropagation()
                      openRun(last)
                    }}
                  >
                    transcript
                  </button>
                </>
              )}
            </div>
          )}
        </div>
        <div className="sched-actions" onClick={(e) => e.stopPropagation()}>
          <button disabled={!!active && active.state !== 'ask'} title="Run it now (skips the budget guard)" onClick={() => act(() => api.runScheduleNow(s.id))}>
            Run now
          </button>
          <button onClick={() => editSchedule({ id: s.id, draft: toInput(s) })}>Edit</button>
          <button onClick={() => act(() => api.setScheduleEnabled(s.id, !s.enabled))}>{s.enabled ? 'Pause' : 'Resume'}</button>
          <button
            className="icon-button small"
            title="Delete"
            onClick={() => confirm(`Delete the schedule "${s.name}" and its history?`) && act(() => api.deleteSchedule(s.id))}
          >
            ×
          </button>
        </div>
      </div>

      {active?.state === 'ask' && (
        <div className="sched-ask">
          <span>{active.reason}</span>
          <span className="spacer" />
          <button className="primary" onClick={() => act(() => api.answerMissedRun(active.id, true))}>
            Run now
          </button>
          <button onClick={() => act(() => api.answerMissedRun(active.id, false))}>Skip</button>
        </div>
      )}

      {open && (
        <div className="sched-history">
          <div className="sched-prompt">{s.prompt}</div>
          {runs.length === 0 && <p className="muted small">No runs yet.</p>}
          {runs.map((run) => (
            <div key={run.id} className="sched-run">
              <span className={`sched-state ${run.state}`}>{STATE_LABEL[run.state]}</span>
              <div className="thread-main">
                <div className="small">
                  {new Date(run.startedAt ?? run.dueAt ?? run.createdAt).toLocaleString()}
                  <span className="muted">
                    {' · '}
                    {CAUSE_LABEL[run.cause]}
                    {run.startedAt && run.endedAt ? ` · took ${duration(run.endedAt - run.startedAt)}` : ''}
                  </span>
                </div>
                {run.reason && <div className="small muted">{run.reason}</div>}
                {usageLine(run) && <div className="small muted">{usageLine(run)}</div>}
                {run.account && (
                  <div className="small muted" data-test="sched-run-account">
                    {run.account.reason}
                  </div>
                )}
                {(run.sessionId || run.agentIds?.length) && project && (
                  <div className="small">
                    {run.sessionId && (
                      <button className="link-button" onClick={() => openRun(run)}>
                        Conversation
                      </button>
                    )}
                    {run.agentIds?.map((agentId, i) => (
                      <button key={agentId} className="link-button" onClick={() => openRun(run, agentId)} title={agentId}>
                        Thread {i + 1}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {(run.state === 'waiting' || run.state === 'queued') && (
                <button className="icon-button small" title="Cancel this run" onClick={() => act(() => api.cancelScheduleRun(run.id))}>
                  ×
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// Only the fields you edit (the rest is the scheduler's bookkeeping).
function toInput(s: Schedule): ScheduleInput {
  const { name, projectId, prompt, trigger, effort, delivery, budget, missed, enabled, notify, runWhenClosed, accountRule } = s
  return { name, projectId, prompt, trigger, effort, delivery, budget, missed, enabled, notify, runWhenClosed, accountRule }
}

export default function SchedulesDialog({ projects }: { projects: Project[] }) {
  const dialog = useScheduleDialog()
  const view = useSchedules()
  const [error, setError] = useState('')
  const [, setTick] = useState(0)

  // Keep "today 08:00" and "Next" fresh while it's open.
  useEffect(() => {
    if (!dialog.open) return
    api.getSchedules().then(setSchedules).catch(() => {})
    const timer = setInterval(() => setTick((n) => n + 1), 30_000)
    return () => clearInterval(timer)
  }, [dialog.open])

  if (!dialog.open) return null
  const editor = dialog.editor
  const names = {
    project: (id: string) => projects.find((p) => p.id === id)?.name,
    schedule: (id: string) => view?.schedules.find((s) => s.id === id)?.name
  }
  const shown = (view?.schedules ?? []).filter((s) => !dialog.projectId || s.projectId === dialog.projectId)
  const filterName = dialog.projectId ? projects.find((p) => p.id === dialog.projectId)?.name : null

  return (
    <div className="modal-backdrop" onMouseDown={() => (editor ? null : closeSchedules())}>
      <div className="modal modal-wide sched-modal" onMouseDown={(e) => e.stopPropagation()}>
        {editor ? (
          <ScheduleEditor
            key={editor.id ?? 'new'}
            initial={editor.draft}
            editingId={editor.id}
            projects={projects}
            view={view}
            onCancel={() => editSchedule(null)}
            onSave={async (input) => {
              setSchedules(await api.saveSchedule(input, editor.id))
              editor.onSaved?.()
              editSchedule(null)
            }}
          />
        ) : (
          <>
            <div className="row">
              <h2>Schedules</h2>
              <select className="bare-select" value={dialog.projectId ?? ''} onChange={(e) => setScheduleFilter(e.target.value || null)}>
                <option value="">All projects</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <span className="spacer" />
              <button
                className="primary"
                disabled={!projects.length}
                onClick={() => editSchedule({ draft: newScheduleDraft({ projectId: dialog.projectId ?? projects[0]?.id ?? '' }) })}
              >
                New schedule
              </button>
              <button className="icon-button" title="Close" onClick={closeSchedules}>
                ×
              </button>
            </div>
            {view?.paused && <div className="info-line small">⏸ {view.paused}</div>}
            {view?.windowsTask.error && <div className="error-line small">{view.windowsTask.error}</div>}
            {view?.windowsTask.startAt && (
              <div className="muted small">Windows will open Evani.App {formatWhen(view.windowsTask.startAt, view.now)} for a scheduled run.</div>
            )}
            {error && <div className="error-line">{error}</div>}
            <div className="sched-list">
              {view &&
                shown.map((s) => (
                  <ScheduleRow
                    key={s.id}
                    schedule={s}
                    runs={view.runs[s.id] ?? []}
                    project={projects.find((p) => p.id === s.projectId)}
                    showProject={!dialog.projectId}
                    view={view}
                    names={names}
                    onView={setSchedules}
                    onError={setError}
                  />
                ))}
              {view && !shown.length && (
                <p className="thread-empty">
                  {filterName ? `No schedules for ${filterName} yet.` : 'No schedules yet.'} A schedule sends a prompt to a project's orchestrator at a
                  time, on a repeat, just after your usage resets, when usage is low, or after other work finishes. You can also schedule a
                  message from the chat box (⏰) or a Next steps item.
                </p>
              )}
              {!view && <p className="muted">Loading…</p>}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

// A small button for the project side: this project's schedules and the next run.
export function ScheduleBadge({ projectId }: { projectId: string }) {
  const view = useSchedules()
  const mine = (view?.schedules ?? []).filter((s) => s.projectId === projectId)
  const running = mine.some((s) => view?.runs[s.id]?.some((r) => r.state === 'running'))
  const next = mine
    .filter((s) => s.enabled && s.nextRunAt !== undefined)
    .map((s) => s.nextRunAt!)
    .sort((a, b) => a - b)[0]
  const title = mine.length
    ? `${mine.length} schedule${mine.length === 1 ? '' : 's'}${next ? ` · next ${formatWhen(next)}` : ''}${running ? ' · one is running' : ''}`
    : 'Schedules: send prompts to this project at set times'
  return (
    <button className={running ? 'text-button sched-badge running' : 'text-button sched-badge'} title={title} onClick={() => openSchedules(projectId)}>
      ⏰{mine.length > 0 && <span className="small"> {mine.length}</span>}
    </button>
  )
}
