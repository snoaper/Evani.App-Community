// Next steps that start by themselves (src/shared/stepTriggers.ts): the parts the
// desktop's Next steps tab and the phone's Next steps pane share.
//
//   TriggerEditor  "Start by itself": at a time (the PC's clock), after threads
//                  (the screen switches to a list of the project's threads: pick
//                  one or more), or after other next steps (pick them in order:
//                  "do this, then this, then this").
//   TriggerLine    what a step waits for, or why it's blocked or missed, with
//                  Try again, Run now and Remove.
//   ChainView      chains as numbered lists with "then" between the steps, each
//                  with how it stands (Waiting, Running, Done, Blocked…).
//
// The scheduler runs on the PC (src/main/stepTriggerCore.ts); every change goes
// through api.setNextStepTrigger, which the PC checks (loops are refused there).

import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import type { NextStep, ProjectActivity } from '../../../shared/types'
import { PHASE_LABEL, chainsOf, msToLocal, pickableThreads, stepPhase, stepRunning, triggerLine, type StepPhase, type TriggerChange, type TriggerInput } from '../../../shared/stepTriggers'
import { api, errorText } from '../util'
import '../stepTrigger.css'

// A step as both screens have it (the phone gets fewer fields).
export type TrigStep = Pick<NextStep, 'id' | 'title' | 'status'> & Partial<NextStep>

const asStep = (s: TrigStep | undefined) => s as NextStep | undefined
const today = () => msToLocal(Date.now())

// A starting time to offer: an hour from now, on the next quarter hour.
function defaultLocal(): string {
  const d = new Date(Date.now() + 60 * 60_000)
  d.setSeconds(0, 0)
  d.setMinutes(Math.ceil(d.getMinutes() / 15) * 15)
  return msToLocal(d.getTime())
}

export function PhaseChip({ phase }: { phase: StepPhase }) {
  return (
    <span className={`trig-chip trig-${phase}`} data-phase={phase}>
      {PHASE_LABEL[phase]}
    </span>
  )
}

type Mode = TriggerInput['kind']
const MODES: { kind: Mode; label: string }[] = [
  { kind: 'time', label: 'At a time' },
  { kind: 'threads', label: 'After threads' },
  { kind: 'steps', label: 'After next steps' }
]

const THREAD_STATE: Record<string, string> = { running: 'Working', ok: 'Finished', failed: 'Ended without finishing', gone: 'Gone' }

export function TriggerEditor({
  projectId,
  step,
  steps,
  onSave,
  onCancel,
  sheet = false
}: {
  projectId: string
  step: TrigStep
  steps: readonly TrigStep[]
  onSave: (change: TriggerChange) => Promise<void>
  onCancel: () => void
  sheet?: boolean // the phone: over the whole pane
}) {
  const t = step.trigger
  const [mode, setMode] = useState<Mode>(t?.kind ?? 'time')
  const [local, setLocal] = useState(t?.kind === 'time' && t.local && (t.at ?? 0) > Date.now() ? t.local : defaultLocal())
  const [threads, setThreads] = useState<string[]>(t?.kind === 'threads' ? (t.threads ?? []).map((x) => x.id) : [])
  const [picked, setPicked] = useState<string[]>(t?.kind === 'steps' ? (t.steps ?? []) : [])
  const [inOrder, setInOrder] = useState(true)
  const [activity, setActivity] = useState<ProjectActivity | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  // The project's threads, once the thread screen is shown.
  useEffect(() => {
    if (mode !== 'threads' || activity) return
    let live = true
    api
      .getActivity(projectId)
      .then((a) => live && setActivity(a as ProjectActivity))
      .catch((e) => live && setError(errorText(e)))
    return () => {
      live = false
    }
  }, [mode, projectId, activity])

  const threadList = useMemo(() => (activity ? pickableThreads(activity.runs as never) : []), [activity])
  // Steps it can wait for: the other open steps, and ones sent and still running.
  const stepChoices = steps.filter((s) => s.id !== step.id && (s.status === 'open' || stepRunning(s as NextStep)))
  const titleOf = (id: string) => steps.find((s) => s.id === id)?.title ?? 'a deleted step'

  const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id])

  const change = (): TriggerChange | null => {
    if (mode === 'time') return local ? { op: 'set', trigger: { kind: 'time', local } } : null
    if (mode === 'threads') return threads.length ? { op: 'set', trigger: { kind: 'threads', threads } } : null
    return picked.length ? { op: 'set', trigger: { kind: 'steps', steps: picked, ...(inOrder && picked.length > 1 ? { inOrder: true } : {}) } } : null
  }
  const ready = change()

  const save = async () => {
    if (!ready) return
    setSaving(true)
    setError('')
    try {
      await onSave(ready)
    } catch (e) {
      setError(errorText(e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
    } finally {
      setSaving(false)
    }
  }

  const body = (
    <div className={sheet ? 'trig-editor trig-sheet-body' : 'trig-editor'} data-trig="editor" data-mode={mode} onClick={(e) => e.stopPropagation()}>
      <div className="trig-editor-head">
        <div className="trig-editor-title">Start by itself</div>
        <div className="trig-editor-step">{step.title}</div>
      </div>
      <div className="trig-modes" role="tablist" aria-label="When it starts">
        {MODES.map((m) => (
          <button key={m.kind} type="button" role="tab" aria-selected={mode === m.kind} className={mode === m.kind ? 'trig-mode on' : 'trig-mode'} data-trig-mode={m.kind} onClick={() => setMode(m.kind)}>
            {m.label}
          </button>
        ))}
      </div>

      {mode === 'time' && (
        <div className="trig-pane" data-trig-pane="time">
          <label className="trig-label">
            Date and time
            <input type="datetime-local" className="trig-time" data-trig="time" value={local} min={today()} onChange={(e) => setLocal(e.target.value)} />
          </label>
          <p className="trig-hint">On your PC’s clock. If Evani.App is closed or the PC is asleep then, the step waits for you to choose Run now.</p>
        </div>
      )}

      {mode === 'threads' && (
        <div className="trig-pane" data-trig-pane="threads">
          <p className="trig-hint">Pick one or more threads in this project. This step starts when all of them have finished.</p>
          {!activity && !error && <p className="trig-hint">Loading threads…</p>}
          {activity && !threadList.length && <p className="trig-hint">No threads in this project yet.</p>}
          <ul className="trig-picks" data-trig="threads">
            {threadList.map((th) => {
              const on = threads.includes(th.id)
              const failed = th.end.state === 'failed' || th.end.state === 'gone'
              return (
                <li key={th.id}>
                  <button type="button" className={on ? 'trig-pick on' : 'trig-pick'} aria-pressed={on} disabled={failed && !on} data-thread={th.id} onClick={() => setThreads((list) => toggle(list, th.id))}>
                    <span className="trig-check" aria-hidden="true">
                      {on ? '✓' : ''}
                    </span>
                    <span className="trig-pick-main">
                      <span className="trig-pick-title">{th.task}</span>
                      <span className={`trig-pick-sub trig-thread-${th.end.state}`}>
                        {THREAD_STATE[th.end.state]}
                        {th.worker ? ` · ${th.worker}` : ''}
                      </span>
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
          {threads.length > 0 && (
            <p className="trig-summary" data-trig="threads-summary">
              {threads.length === 1 ? 'Starts when this thread finishes.' : `Starts when all ${threads.length} threads finish.`}
            </p>
          )}
        </div>
      )}

      {mode === 'steps' && (
        <div className="trig-pane" data-trig-pane="steps">
          <p className="trig-hint">Tap the steps to do first, in the order you want them done.</p>
          {!stepChoices.length && <p className="trig-hint">There are no other steps to wait for.</p>}
          <ul className="trig-picks" data-trig="steps">
            {stepChoices.map((s) => {
              const n = picked.indexOf(s.id)
              return (
                <li key={s.id}>
                  <button type="button" className={n >= 0 ? 'trig-pick on' : 'trig-pick'} aria-pressed={n >= 0} data-pick-step={s.id} onClick={() => setPicked((list) => toggle(list, s.id))}>
                    <span className="trig-check trig-num" aria-hidden="true">
                      {n >= 0 ? n + 1 : ''}
                    </span>
                    <span className="trig-pick-main">
                      <span className="trig-pick-title">{s.title}</span>
                      {s.status !== 'open' && <span className="trig-pick-sub">Running now</span>}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
          {picked.length > 1 && (
            <label className="trig-toggle">
              <input type="checkbox" checked={inOrder} data-trig="in-order" onChange={(e) => setInOrder(e.target.checked)} />
              One after another (a chain)
            </label>
          )}
          {picked.length > 0 && (
            <ol className="trig-chain trig-preview" data-trig="preview">
              {inOrder || picked.length === 1 ? (
                <>
                  {picked.map((id, i) => (
                    <li key={id} className="trig-chain-step">
                      {i > 0 && <span className="trig-then">then</span>}
                      <span className="trig-num-badge">{i + 1}</span>
                      <span className="trig-chain-title">{titleOf(id)}</span>
                    </li>
                  ))}
                  <li className="trig-chain-step trig-this">
                    <span className="trig-then">then</span>
                    <span className="trig-num-badge">{picked.length + 1}</span>
                    <span className="trig-chain-title">{step.title}</span>
                  </li>
                </>
              ) : (
                <li className="trig-chain-step trig-this">
                  <span className="trig-chain-title">
                    Starts when all {picked.length} are done: {picked.map(titleOf).join(', ')}
                  </span>
                </li>
              )}
            </ol>
          )}
        </div>
      )}

      {error && (
        <div className="trig-error" data-trig="error" role="alert">
          {error}
        </div>
      )}
      <div className="trig-buttons">
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="primary" data-trig="save" disabled={!ready || saving} onClick={save}>
          {saving ? 'Saving…' : mode === 'time' ? 'Start then' : 'Wait for these'}
        </button>
      </div>
    </div>
  )

  if (!sheet) return body
  // Over the whole phone screen (on body: the sliding panes are transformed, so fixed would stay inside them).
  return createPortal(
    <div className="trig-sheet" role="dialog" aria-modal="true" aria-label="Start by itself">
      {body}
    </div>,
    document.body
  )
}

// The line under a step with a trigger: what it waits for, or why it's stuck, and what you can do.
export function TriggerLine({ step, steps, onChange, canEdit = true }: { step: TrigStep; steps: readonly TrigStep[]; onChange: (change: TriggerChange) => void; canEdit?: boolean }) {
  const t = step.trigger
  if (!t || step.status !== 'open' || t.state === 'started') return null
  const phase = stepPhase(asStep(step))
  const line = triggerLine(step as NextStep, steps, today())
  const text = phase === 'blocked' ? line.replace(/^Blocked: (.)/, (_, c: string) => c.toUpperCase()) : line
  const act = (op: TriggerChange['op'], label: string, title: string) => (
    <button type="button" className="link-button trig-act" data-trig-act={op} title={title} onClick={(e) => (e.stopPropagation(), onChange({ op } as TriggerChange))}>
      {label}
    </button>
  )
  return (
    <div className={`trig-line trig-line-${phase}`} data-trig="line" data-phase={phase}>
      <PhaseChip phase={phase} />
      <span className="trig-line-text">{text}</span>
      {canEdit && (
        <span className="trig-line-acts">
          {t.state === 'missed' && act('runNow', 'Run now', 'Send it to the orchestrator now')}
          {t.state === 'blocked' && act('retry', 'Try again', 'Wait again (a time that has passed starts it now)')}
          {act('clear', 'Remove trigger', 'Back to a plain step that starts when you send it')}
        </span>
      )}
    </div>
  )
}

// Chains ("do this, then this, then this") as numbered lists. Only ones with a step still to come.
export function ChainView({ steps }: { steps: readonly TrigStep[] }) {
  const chains = chainsOf(steps).filter((ids) => ids.some((id) => ['open', 'waiting', 'held', 'blocked', 'missed', 'queued', 'running'].includes(stepPhase(asStep(steps.find((s) => s.id === id))))))
  if (!chains.length) return null
  return (
    <section className="trig-chains" data-trig="chains" aria-label="Chains">
      <div className="trig-chains-title">{chains.length === 1 ? 'Chain' : 'Chains'}</div>
      {chains.map((ids) => (
        <ol key={ids[0]} className="trig-chain" data-trig="chain">
          {ids.map((id, i) => {
            const s = steps.find((x) => x.id === id)
            return (
              <li key={id} className="trig-chain-step" data-chain-step={id}>
                {i > 0 && <span className="trig-then">then</span>}
                <span className="trig-num-badge">{i + 1}</span>
                <span className="trig-chain-title">{s?.title ?? 'A deleted step'}</span>
                <PhaseChip phase={stepPhase(asStep(s))} />
              </li>
            )
          })}
        </ol>
      ))}
    </section>
  )
}
