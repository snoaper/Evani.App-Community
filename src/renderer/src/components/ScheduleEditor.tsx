// The schedule editor: what to send, to which project, when, and how careful
// to be about it (busy project, usage budget, missed runs, notifications).

import { useMemo, useState } from 'react'
import type { Effort, Project, ScheduleDelivery, ScheduleInput, ScheduleTrigger, SchedulesView } from '../../../shared/types'
import { checkSchedule, describeCron, describeTrigger, formatWhen, isTimedTrigger, nextClockTimes, parseCron, parseTime } from '../../../shared/schedule'
import Dictate from './Dictate'

type Kind = ScheduleTrigger['kind']

const KINDS: { value: Kind; label: string }[] = [
  { value: 'once', label: 'Once, at a date and time' },
  { value: 'daily', label: 'Every day' },
  { value: 'weekdays', label: 'Every weekday (Mon–Fri)' },
  { value: 'weekly', label: 'Weekly, on chosen days' },
  { value: 'hours', label: 'Every N hours' },
  { value: 'cron', label: 'Advanced (cron expression)' },
  { value: 'reset', label: 'When my usage resets' },
  { value: 'below', label: 'When usage is below X%' },
  { value: 'after', label: 'After something finishes' }
]

const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh']
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0]

const pad = (n: number) => String(n).padStart(2, '0')
function toInput(time: number): string {
  const d = new Date(time)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const fromInput = (value: string) => new Date(value).getTime() // "YYYY-MM-DDTHH:MM" is local time

function nextHour(): number {
  const d = new Date(Date.now() + 60 * 60 * 1000)
  d.setMinutes(0, 0, 0)
  return d.getTime()
}

// A new trigger of another kind, keeping the time of day where both have one.
function switchKind(kind: Kind, from: ScheduleTrigger): ScheduleTrigger {
  const time = 'time' in from ? from.time : '08:00'
  switch (kind) {
    case 'once':
      return { kind, at: nextHour() + 60 * 60 * 1000 }
    case 'daily':
    case 'weekdays':
      return { kind, time }
    case 'weekly':
      return { kind, days: [1], time }
    case 'hours':
      return { kind, every: 4, from: nextHour() }
    case 'cron':
      return { kind, expr: from.kind === 'weekdays' ? `${parseTime(time)?.m ?? 0} ${parseTime(time)?.h ?? 8} * * 1-5` : '0 8 * * 1-5' }
    case 'reset':
      return { kind, limit: 'week', delayMin: 1 }
    case 'below':
      return { kind, limit: 'week', percent: 30 }
    case 'after':
      return { kind, event: 'thread', cooldownMin: 30 }
  }
}

interface Props {
  initial: ScheduleInput
  editingId?: string
  projects: Project[]
  view: SchedulesView | null
  onSave: (input: ScheduleInput) => Promise<void>
  onCancel: () => void
}

export default function ScheduleEditor({ initial, editingId, projects, view, onSave, onCancel }: Props) {
  const [draft, setDraft] = useState<ScheduleInput>(initial)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const t = draft.trigger
  const set = (changes: Partial<ScheduleInput>) => setDraft((d) => ({ ...d, ...changes }))
  const setTrigger = (changes: Partial<ScheduleTrigger>) => setDraft((d) => ({ ...d, trigger: { ...d.trigger, ...changes } as ScheduleTrigger }))

  // When it would run: a description and the next three times.
  const preview = useMemo(() => {
    const names = {
      project: (id: string) => projects.find((p) => p.id === id)?.name,
      schedule: (id: string) => view?.schedules.find((s) => s.id === id)?.name
    }
    let text = ''
    let problem = ''
    try {
      text = t.kind === 'cron' ? describeCron(t.expr) : describeTrigger(t, names)
    } catch (e) {
      problem = (e as Error).message
    }
    if (t.kind === 'cron' && !problem) {
      try {
        parseCron(t.expr)
      } catch (e) {
        problem = (e as Error).message
      }
    }
    const times = problem ? [] : nextClockTimes(t, Date.now(), 3)
    let note = ''
    if (t.kind === 'reset' || t.kind === 'below') {
      const u = view?.usage[t.limit]
      const label = t.limit === 'session' ? 'Session' : 'Week'
      note = u
        ? `${label} now ${Math.round(u.percent)}%${u.resetsAt ? `, resets ${formatWhen(u.resetsAt)}` : ''} (reading from ${formatWhen(u.at)}).`
        : `No ${label.toLowerCase()} reading yet; it arrives with the usage meter.`
    }
    return { text, times, problem, note }
  }, [JSON.stringify(t), view, projects])

  const save = async () => {
    const problem = checkSchedule(draft)
    if (problem && !(editingId && t.kind === 'once' && problem.includes('future'))) return setError(problem)
    setSaving(true)
    setError('')
    try {
      await onSave(draft)
    } catch (e) {
      setError((e as Error).message.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, ''))
      setSaving(false)
    }
  }

  const budget = draft.budget
  const setBudget = (changes: Partial<NonNullable<ScheduleInput['budget']>> | null) =>
    set({ budget: changes === null ? undefined : { whenOver: 'skip', ...budget, ...changes } })
  const percentInput = (value: number | undefined, onChange: (n: number | undefined) => void) => (
    <input
      type="number"
      min={1}
      max={100}
      className="sched-num"
      value={value ?? ''}
      placeholder="—"
      onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
    />
  )
  const others = (view?.schedules ?? []).filter((s) => s.id !== editingId)

  return (
    <form
      className="sched-editor"
      onSubmit={(e) => {
        e.preventDefault()
        save()
      }}
    >
      <h2>{editingId ? 'Edit schedule' : 'New schedule'}</h2>
      <div className="row sched-gap">
        <label>
          Name
          <Dictate>
            <input autoFocus value={draft.name} placeholder="e.g. Nightly tests" onChange={(e) => set({ name: e.target.value })} />
          </Dictate>
        </label>
        <label>
          Project
          <select value={draft.projectId} onChange={(e) => set({ projectId: e.target.value })}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        Prompt for the orchestrator
        <Dictate>
          <textarea
            rows={4}
            value={draft.prompt}
            placeholder="e.g. Run the test suite and fix failures"
            onChange={(e) => set({ prompt: e.target.value })}
          />
        </Dictate>
      </label>
      <p className="muted small">
        Sent as “⏰ Scheduled: {draft.name || 'name'}” so it stands out from your own messages. Use <code>{'{next step}'}</code> or{' '}
        <code>{'{next step 2}'}</code> for whatever is at that place in Next steps when it runs.
      </p>

      <div className="sched-section">
        <label>
          When
          <select value={t.kind} onChange={(e) => set({ trigger: switchKind(e.target.value as Kind, t) })}>
            {KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
        </label>

        {t.kind === 'once' && (
          <label>
            Date and time
            <input type="datetime-local" value={toInput(t.at)} onChange={(e) => e.target.value && setTrigger({ at: fromInput(e.target.value) })} />
          </label>
        )}
        {(t.kind === 'daily' || t.kind === 'weekdays') && (
          <label>
            Time
            <input type="time" value={t.time} onChange={(e) => setTrigger({ time: e.target.value })} />
          </label>
        )}
        {t.kind === 'weekly' && (
          <div className="row sched-gap">
            <div className="sched-days">
              {WEEK_ORDER.map((d) => (
                <button
                  type="button"
                  key={d}
                  className={t.days.includes(d) ? 'sched-day on' : 'sched-day'}
                  onClick={() => setTrigger({ days: t.days.includes(d) ? t.days.filter((x) => x !== d) : [...t.days, d] })}
                >
                  {DAYS[d]}
                </button>
              ))}
            </div>
            <label className="sched-narrow">
              Time
              <input type="time" value={t.time} onChange={(e) => setTrigger({ time: e.target.value })} />
            </label>
          </div>
        )}
        {t.kind === 'hours' && (
          <div className="row sched-gap">
            <label className="sched-narrow">
              Every (hours)
              <input type="number" min={1} max={168} value={t.every} onChange={(e) => setTrigger({ every: Number(e.target.value) || 1 })} />
            </label>
            <label>
              Starting
              <input type="datetime-local" value={toInput(t.from)} onChange={(e) => e.target.value && setTrigger({ from: fromInput(e.target.value) })} />
            </label>
          </div>
        )}
        {t.kind === 'cron' && (
          <label>
            Cron expression (minute hour day-of-month month weekday)
            <Dictate>
              <input className="mono" value={t.expr} onChange={(e) => setTrigger({ expr: e.target.value })} placeholder="0 8 * * 1-5" />
            </Dictate>
          </label>
        )}
        {(t.kind === 'reset' || t.kind === 'below') && (
          <div className="row sched-gap">
            <label>
              Limit
              <select value={t.limit} onChange={(e) => setTrigger({ limit: e.target.value as 'session' | 'week' })}>
                <option value="week">Week</option>
                <option value="session">Session (5-hour; Claude may no longer report it)</option>
              </select>
            </label>
            {t.kind === 'reset' ? (
              <label className="sched-narrow">
                Minutes after the reset
                <input type="number" min={0} max={1440} value={t.delayMin} onChange={(e) => setTrigger({ delayMin: Math.max(0, Number(e.target.value) || 0) })} />
              </label>
            ) : (
              <label className="sched-narrow">
                Below (%)
                <input type="number" min={1} max={100} value={t.percent} onChange={(e) => setTrigger({ percent: Number(e.target.value) || 0 })} />
              </label>
            )}
          </div>
        )}
        {t.kind === 'after' && (
          <div className="row sched-gap">
            <label>
              After
              <select value={t.event} onChange={(e) => setTrigger({ event: e.target.value as 'thread' | 'idle' | 'schedule' })}>
                <option value="thread">A thread finishes</option>
                <option value="idle">The project goes idle</option>
                <option value="schedule">Another schedule finishes</option>
              </select>
            </label>
            {t.event === 'schedule' ? (
              <label>
                Schedule
                <select value={t.scheduleId ?? ''} onChange={(e) => setTrigger({ scheduleId: e.target.value || undefined })}>
                  <option value="">Pick one…</option>
                  {others.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <>
                <label>
                  In project
                  <select value={t.projectId ?? ''} onChange={(e) => setTrigger({ projectId: e.target.value || undefined })}>
                    <option value="">The target project</option>
                    {projects
                      .filter((p) => p.id !== draft.projectId)
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="sched-narrow" title="Don't run again within this many minutes">
                  Cooldown (min)
                  <input
                    type="number"
                    min={0}
                    value={t.cooldownMin ?? 30}
                    onChange={(e) => setTrigger({ cooldownMin: Math.max(0, Number(e.target.value) || 0) })}
                  />
                </label>
              </>
            )}
          </div>
        )}

        <div className={preview.problem ? 'sched-preview bad' : 'sched-preview'}>
          {preview.problem ? (
            preview.problem
          ) : (
            <>
              <strong>{preview.text}</strong>
              {preview.times.length > 0 && <span className="muted"> · next: {preview.times.map((x) => formatWhen(x)).join(', ')}</span>}
              {preview.note && <div className="muted small">{preview.note}</div>}
            </>
          )}
        </div>
      </div>

      <div className="sched-section sched-options">
        <label>
          Worker effort hint
          <select value={draft.effort ?? ''} onChange={(e) => set({ effort: (e.target.value || undefined) as Effort | undefined })}>
            <option value="">Let the orchestrator decide</option>
            {EFFORTS.map((x) => (
              <option key={x} value={x}>
                {x}
              </option>
            ))}
          </select>
        </label>
        <label>
          If the project is busy
          <select value={draft.delivery} onChange={(e) => set({ delivery: e.target.value as ScheduleDelivery })}>
            <option value="idle">Wait until it's idle, then send</option>
            <option value="queue">Queue behind the current work</option>
            <option value="skip">Skip this run</option>
          </select>
        </label>
        <label>
          If Evani.App was closed at the time
          <select value={draft.missed} onChange={(e) => set({ missed: e.target.value as ScheduleInput['missed'] })}>
            <option value="run">Run once when it starts</option>
            <option value="skip">Skip it</option>
            <option value="ask">Ask me</option>
          </select>
        </label>
        <label>
          Claude account
          <select data-test="sched-account-rule" value={draft.accountRule ?? 'one-then-two'} onChange={(e) => set({ accountRule: e.target.value as NonNullable<ScheduleInput['accountRule']> })}>
            <option value="one-then-two">Account 1, or Account 2 if Account 1 has run out</option>
            <option value="project">The project's own account</option>
          </select>
        </label>
      </div>

      <div className="sched-section">
        <label className="checkbox">
          <input type="checkbox" checked={!!budget} onChange={(e) => setBudget(e.target.checked ? { session: 80, week: 90 } : null)} />
          <span>Budget guard: don't start if usage is high</span>
        </label>
        {budget && (
          <div className="sched-budget">
            <span>Session above</span>
            {percentInput(budget.session, (session) => setBudget({ session }))}
            <span>% or week above</span>
            {percentInput(budget.week, (week) => setBudget({ week }))}
            <span>%:</span>
            <select value={budget.whenOver} onChange={(e) => setBudget({ whenOver: e.target.value as 'skip' | 'wait' })}>
              <option value="skip">skip the run</option>
              <option value="wait">wait until it drops</option>
            </select>
            <label className="checkbox sched-inline">
              <input type="checkbox" checked={!!budget.stopRunning} onChange={(e) => setBudget({ stopRunning: e.target.checked })} />
              <span>Stop a run that goes over while it's running</span>
            </label>
          </div>
        )}
      </div>

      <div className="sched-section row wrap sched-gap">
        <label className="checkbox sched-inline">
          <input type="checkbox" checked={draft.notify.start} onChange={(e) => set({ notify: { ...draft.notify, start: e.target.checked } })} />
          <span>Notify when it starts</span>
        </label>
        <label className="checkbox sched-inline">
          <input type="checkbox" checked={draft.notify.finish} onChange={(e) => set({ notify: { ...draft.notify, finish: e.target.checked } })} />
          <span>Notify when it finishes</span>
        </label>
        <label className="checkbox sched-inline">
          <input type="checkbox" checked={draft.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
          <span>Enabled</span>
        </label>
      </div>

      {isTimedTrigger(t) && (
        <div className="sched-section">
          <label className="checkbox" title={view?.windowsTask.note}>
            <input
              type="checkbox"
              checked={!!draft.runWhenClosed}
              disabled={!view?.windowsTask.available && !draft.runWhenClosed}
              onChange={(e) => set({ runWhenClosed: e.target.checked || undefined })}
            />
            <span>Run even when Evani.App is closed</span>
          </label>
          <p className="muted small">
            Adds one Windows Task Scheduler task (“Evani.App\Scheduled start”) that opens Evani.App a minute before the run, if you're signed
            in. If Evani.App is already open it just comes to the front. Evani.App updates or removes the task itself.
            {view?.windowsTask.note && ` ${view.windowsTask.note}`}
          </p>
        </div>
      )}

      {error && <div className="error-line">{error}</div>}
      <div className="row end">
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={saving}>
          {editingId ? 'Save' : 'Create schedule'}
        </button>
      </div>
    </form>
  )
}
