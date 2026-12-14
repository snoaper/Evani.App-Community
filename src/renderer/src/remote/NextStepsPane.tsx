// Evani Remote's sixth pane (docs/remote.md): the project's Next steps.
// The desktop's Next steps tab shows the ranked to-do list; here the phone draws
// the open steps in the same order (nextsteps.list on the remote list sends the
// open ones with title, detail, size, suggested worker and start trigger, then
// the sent or finished steps a chain links to). It looks again when the list
// changes on the PC (nextsteps:update), when the phone reconnects, when the
// pane is shown, and on "Refresh".
// A full-access phone can set when a step starts by itself (at a time, after
// threads, after other steps: components/StepTrigger.tsx, the same editor as the
// desktop's); the PC checks every change (nextsteps.trigger, scope send).
// Nothing else can be edited, finished or sent from here.

import { useCallback, useEffect, useRef, useState } from 'react'
import type { NextStep, Project } from '../../../shared/types'
import type { TriggerChange } from '../../../shared/stepTriggers'
import { workerLabel } from '../../../shared/workers'
import { api, errorText } from '../util'
import { ChainView, TriggerEditor, TriggerLine } from '../components/StepTrigger'
import { client } from './remoteApi'

type Step = Pick<NextStep, 'id' | 'title'> & Partial<NextStep>

const SIZE_NAMES: Record<string, string> = { S: 'Small', M: 'Medium', L: 'Large', XL: 'Extra large' }

// Older PCs send no status: everything they send is open.
const withStatus = (list: Step[]) => list.map((s) => (s.status ? s : { ...s, status: 'open' as const })) as (Step & Pick<NextStep, 'status'>)[]

export default function NextStepsPane({ project, visible, connected, scope }: { project: Project; visible: boolean; connected: boolean; scope?: 'view' | 'send' | null }) {
  const [steps, setSteps] = useState<(Step & Pick<NextStep, 'status'>)[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<string | null>(null) // the step whose start editor is open
  const [lineError, setLineError] = useState('')
  const asked = useRef(0)
  const canEdit = scope === 'send' && connected

  const take = useCallback((r: unknown): boolean => {
    const list = (r as { steps?: Step[] } | null)?.steps
    if (!Array.isArray(list)) return false
    setSteps(withStatus(list))
    return true
  }, [])

  const load = useCallback(() => {
    const n = ++asked.current
    setBusy(true)
    api
      .getNextSteps(project.id)
      .then((r) => {
        if (n !== asked.current) return
        if (!take(r)) setSteps([])
        setError('')
      })
      .catch((e) => n === asked.current && setError(errorText(e)))
      .finally(() => n === asked.current && setBusy(false))
  }, [project.id, take])

  // At once, again each time the pane is shown and the phone is back on the PC.
  useEffect(() => {
    if (visible && connected) load()
  }, [visible, connected, load])
  // The list changed on the PC.
  useEffect(
    () =>
      api.onNextSteps((id, next) => {
        if (id !== project.id) return
        asked.current++ // an older answer still on its way is out of date
        if (take(next)) setError('')
      }),
    [project.id, take]
  )

  // A trigger change: the PC checks it (loops are refused) and answers with the new list.
  const change = async (stepId: string, c: TriggerChange) => {
    const r: unknown = await api.setNextStepTrigger(project.id, stepId, c)
    asked.current++
    take(r)
  }
  const lineChange = (stepId: string, c: TriggerChange) => {
    setLineError('')
    change(stepId, c).catch((e) => setLineError(errorText(e)))
  }

  const open = steps?.filter((s) => s.status === 'open') ?? null
  const editStep = editing ? open?.find((s) => s.id === editing) : undefined

  return (
    <div className="nextsteps-pane" data-pane-body="nextsteps">
      <header className="nextsteps-head">
        <div className="nextsteps-heading">
          <h2>Next steps</h2>
          <p className="muted small">{project.name}</p>
        </div>
        <button type="button" className="nextsteps-refresh" data-remote="nextsteps-refresh" onClick={load} disabled={busy || !connected} aria-label="Refresh next steps">
          {busy ? 'Refreshing…' : 'Refresh'}
        </button>
      </header>
      {!connected && <p className="nextsteps-note muted" data-nextsteps="offline">Not connected to your PC right now.{steps ? ' This is the list as it was.' : ' The list shows once it reconnects.'}</p>}
      {error && connected && <p className="nextsteps-note remote-error">{error}</p>}
      {lineError && <p className="nextsteps-note remote-error">{lineError}</p>}
      {!steps && !error && connected && <p className="nextsteps-note muted">Loading…</p>}
      {open && open.length === 0 && <p className="nextsteps-note muted" data-nextsteps="empty">No next steps yet.</p>}
      {steps && <ChainView steps={steps} />}
      {open && open.length > 0 && (
        <ol className="nextsteps-list">
          {open.map((s, i) => (
            <li key={s.id} className="nextsteps-item" data-step={s.id}>
              <span className="nextsteps-rank" aria-hidden="true">
                {i + 1}
              </span>
              <div className="nextsteps-body">
                <div className="nextsteps-title">{s.title}</div>
                {s.detail && <div className="nextsteps-detail">{s.detail}</div>}
                <TriggerLine step={s} steps={steps ?? []} canEdit={canEdit} onChange={(c) => lineChange(s.id, c)} />
                <div className="nextsteps-chips">
                  {s.size && (
                    <span className="nextsteps-chip" title={`Size: ${SIZE_NAMES[s.size] ?? s.size}`}>
                      {s.size}
                    </span>
                  )}
                  {s.effort && (
                    <span className="nextsteps-chip" title="Suggested worker">
                      {workerLabel({ model: s.model ?? 'opus', effort: s.effort }, true)}
                    </span>
                  )}
                  {canEdit && (
                    <button type="button" className="nextsteps-start" data-trig="open" onClick={() => setEditing(s.id)}>
                      {s.trigger && s.trigger.state !== 'started' ? 'Change start…' : 'Start…'}
                    </button>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ol>
      )}
      <p className="nextsteps-foot muted small" data-nextsteps="foot">
        {scope === 'send'
          ? 'Tap Start… to have a step start by itself. Change the rest of the list on your PC, in Evani.App under Next steps.'
          : 'View only. To set when steps start from this phone, pair it again for full access: scan the QR code in Evani.App under Settings › Evani Remote.'}
      </p>
      {editStep && canEdit && (
        <TriggerEditor
          sheet
          projectId={project.id}
          step={editStep}
          steps={steps ?? []}
          onCancel={() => setEditing(null)}
          onSave={async (c) => {
            await change(editStep.id, c)
            setEditing(null)
          }}
        />
      )}
    </div>
  )
}
