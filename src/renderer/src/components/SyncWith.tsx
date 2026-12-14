// "Sync with…" from a project's right-click menu (docs/sync-with.md): every PC linked through Evani.Link with a
// switch, which PCs this project is synced with, "Run on" and "Stop syncing". Ticking a PC asks on this PC first (a
// Windows box from Evani.App itself), then on the other PC; only after both say Yes do prompts cross. No folder is
// copied. The window names a PC by its number in the list: it never gets a device id.

import { useEffect, useState } from 'react'
import type { Project } from '../../../shared/types'
import { IF_PICKED_OFF, STOP_SYNCING, SYNC_INTRO, SYNC_MENU_LABEL, problemWords, type RunOnChoice, type SyncPcView } from '../../../shared/projectSync'
import { api, errorText } from '../util'
import { useSyncView } from '../projectSyncStore'
import '../settings.css'
import '../projectSync.css'

interface Props {
  project: Project
  onClose: () => void
}

const stateWords = (pc: SyncPcView): string => (pc.state === 'on' ? 'Synced' : pc.state === 'asked' ? 'Waiting for Yes' : pc.state === 'declined' ? 'Said No' : pc.linked ? 'Linked' : 'Off')

export default function SyncWith({ project, onClose }: Props) {
  const { view, setView } = useSyncView(project.id, { quick: false, everyMs: 4000 })
  const [busy, setBusy] = useState<number | 'all' | 'run' | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const act = async (what: number | 'all' | 'run', fn: () => Promise<typeof view>) => {
    setBusy(what)
    setError('')
    try {
      const v = await fn()
      if (v) setView(v)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(null)
    }
  }
  const flip = (pc: SyncPcView, on: boolean) => act(pc.n, () => (on ? api.projectSyncBind(project.id, pc.n) : api.projectSyncUnbind(project.id, pc.n)))
  const runOn = (raw: string) => {
    const choice: RunOnChoice = raw === 'auto' || raw === 'here' ? raw : Number(raw)
    void act('run', () => api.projectSyncRunOn(project.id, choice))
  }

  const problem = view?.problem ? problemWords(view.problem) : null
  const on = view?.pcs.filter((p) => p.state === 'on') ?? []
  const any = !!view?.pcs.some((p) => p.state !== 'none')
  const names = on.map((p) => p.name)
  const status = !view ? '' : names.length ? `Synced with ${names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`}.` : 'Not synced with any PC yet.'

  return (
    <div className="modal-backdrop" data-test="sync-with" onMouseDown={onClose}>
      <div className="modal sync-with" role="dialog" aria-label={`${SYNC_MENU_LABEL} ${project.name}`} onMouseDown={(e) => e.stopPropagation()}>
        <h2 className="sync-with-title" title={project.name}>
          Sync “{project.name}” with…
        </h2>
        <p className="muted small">{SYNC_INTRO}</p>
        {!view && <p className="muted small">Looking for your linked PCs…</p>}
        {problem && (
          <div className="sync-with-problem" role="status" data-test="sync-with-problem">
            <strong>{problem.title}</strong>
            <span>{problem.text}</span>
          </div>
        )}
        {view && view.pcs.length > 0 && (
          <>
            <div className="sync-with-status" data-test="sync-with-status" role="status">
              {status}
            </div>
            <ul className="sync-with-list" data-test="sync-with-list">
              {view.pcs.map((pc) => {
                const checked = pc.state === 'on' || pc.state === 'asked'
                const cannot = !checked && (!pc.linked || !!view.problem)
                return (
                  <li key={pc.n} data-state={pc.state}>
                    <label title={checked ? `Stop syncing ${project.name} with ${pc.name}` : cannot ? `${pc.name} is off or not linked right now` : `Sync ${project.name} with ${pc.name}`}>
                      <span className="sync-with-pc">
                        <span className="sync-with-name" title={pc.name}>
                          {pc.name}
                        </span>
                        <span className={`sync-with-state ${pc.state}`}>{stateWords(pc)}</span>
                      </span>
                      <input
                        type="checkbox"
                        role="switch"
                        className="set-toggle"
                        checked={checked}
                        disabled={busy !== null || cannot || view.busy}
                        aria-label={`${pc.name}: ${stateWords(pc)}`}
                        onChange={(e) => void flip(pc, e.target.checked)}
                      />
                    </label>
                    <div className="sync-with-note muted small">{pc.note}</div>
                    {pc.step && (
                      <div className="sync-with-note muted small" data-test="sync-with-step" data-step={pc.step.kind}>
                        {pc.step.line}
                      </div>
                    )}
                    {pc.mail && (
                      <div className={`sync-with-note small${pc.mail.kind === 'clash' || pc.mail.kind === 'failed' ? '' : ' muted'}`} data-test="sync-with-mail" data-mail={pc.mail.kind} role={pc.mail.kind === 'clash' ? 'status' : undefined}>
                        {pc.mail.line}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          </>
        )}
        {(typeof busy === 'number' || view?.busy) && (
          <div className="sync-with-box muted small" role="status" data-test="sync-with-box">
            Windows is asking you to confirm in a box on this PC. Answer it to carry on.
          </div>
        )}
        {view?.synced && (
          <div className="sync-with-run" data-test="sync-with-run">
            <label htmlFor="sync-with-run-on">Run new prompts on</label>
            <select id="sync-with-run-on" value={String(view.runOn)} disabled={busy !== null} onChange={(e) => runOn(e.target.value)}>
              <option value="auto">Automatic: the PC that has the files and the most room</option>
              <option value="here">This PC{view.thisPc ? ` (${view.thisPc})` : ''}</option>
              {on.map((p) => (
                <option key={p.n} value={String(p.n)}>
                  {p.name}
                </option>
              ))}
            </select>
            <p className="muted small">{IF_PICKED_OFF}</p>
          </div>
        )}
        {error && <div className="error-line">{error}</div>}
        <div className="modal-actions sync-with-actions">
          {any && (
            <button type="button" className="danger" data-test="sync-with-stop" disabled={busy !== null} title={`Stop syncing ${project.name} with every PC. Nothing is deleted.`} onClick={() => void act('all', () => api.projectSyncUnbind(project.id, null))}>
              {STOP_SYNCING}
            </button>
          )}
          <button type="button" className="primary" data-test="sync-with-done" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  )
}
