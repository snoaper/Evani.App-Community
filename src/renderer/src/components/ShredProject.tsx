// "Shred project" from a project's right-click menu (src/main/shred.ts; the Evani Bible's SAFE-28 and SAFE-50): the
// question, at once ("Shred <name>? Are you sure?"): nothing is measured or listed before it (see SAFE-50). He types the project's name to confirm;
// Cancel, Esc or a click outside leave every file and setting as it was. Once he confirms, the window closes at once and
// the shred runs in the background (shredJobCore.ts): the project's row shows "Shredding" with its progress, and a
// short notice (ShredNotice.tsx) says when it is done, or offers Try again and Leave it. Nothing online is touched.
// Its paused or running work doesn't block it: a plain notice says the shred stops that work and removes it too.
// A shred that stopped part way shows what happened and what is left, with Try again (in the background too) and Leave it.
// Fits a 700 px half window and 2560 px (OWN-06): one column, long paths shortened with "…" and a tooltip.

import { useEffect, useRef, useState } from 'react'
import type { AppState, Project } from '../../../shared/types'
import { SHRED_ASK, SHRED_LABEL, SHRED_PARTIAL, doneWords, laterWords, nameMatches, workNotice, type ShredPlan, type ShredProgressView, type ShredResult } from '../../../shared/shred'
import { api, errorText } from '../util'
import '../shred.css'

interface Props {
  project: Project
  onChange: (state: AppState) => void
  onClose: () => void
  // A question already asked (tests/shred.test.mjs draws the dialog with it); otherwise it asks for one when it opens.
  initialPlan?: Plan
}

type Plan = ShredPlan & { kept?: { path: string; why: string }[] }

export default function ShredProject({ project, onChange, onClose, initialPlan }: Props) {
  const [plan, setPlan] = useState<Plan | null>(initialPlan ?? null)
  const [error, setError] = useState('')
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<ShredResult | null>(null)
  // A shred that stopped part way: from the plan (it stopped earlier, or Evani.App closed meanwhile).
  const [partial, setPartial] = useState<ShredProgressView | null>(initialPlan?.resume ?? null)
  const live = useRef(true)

  useEffect(() => {
    live.current = true
    if (!initialPlan)
      api
        .shredPlan(project.id)
        .then((p) => {
          if (!live.current) return
          setPlan(p)
          setPartial(p.resume ?? null)
        })
        .catch((e) => live.current && setError(errorText(e)))
    return () => {
      live.current = false
    }
  }, [project.id])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  const ready = !!plan && !plan.refusal && !plan.blockers.length && nameMatches(typed, project.name) && !busy
  const notice = plan && !plan.refusal ? workNotice(plan.work) : null

  // Shred: it starts in the background and the window closes at once (its row and a notice say how it goes).
  const started = (r: ShredResult & { state?: AppState }): boolean => {
    if (r.state) onChange(r.state)
    if (r.started) {
      onClose()
      return true
    }
    setError(r.why ?? 'It couldn’t be shredded.')
    return false
  }
  const shred = async () => {
    if (!plan || !ready) return
    setBusy(true)
    setError('')
    try {
      started(await api.shredProject(project.id, plan.token, typed))
    } catch (e) {
      setError(errorText(e))
    } finally {
      if (live.current) setBusy(false)
    }
  }
  // Try again carries on from where it stopped, in the background too.
  const again = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      started(await api.shredAgain(project.id))
    } catch (e) {
      setError(errorText(e))
    } finally {
      if (live.current) setBusy(false)
    }
  }

  const leave = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const r = await api.shredLeave(project.id)
      if (r.state) onChange(r.state)
      if (!r.ok) setError(r.why ?? 'It couldn’t be left as it is.')
      else if (r.removedFromList) {
        setPartial(null)
        setDone(r)
      } else onClose()
    } catch (e) {
      setError(errorText(e))
    } finally {
      if (live.current) setBusy(false)
    }
  }

  const title = `Shred ${project.name}?`
  const bin = plan?.bin.name ?? 'Recycle Bin'
  return (
    <div className="modal-backdrop" data-test="shred-dialog" onMouseDown={() => !busy && onClose()}>
      <div className="modal shred-modal" role="dialog" aria-modal="true" aria-label={title} onMouseDown={(e) => e.stopPropagation()}>
        <h2 className="shred-title" title={title}>
          {title}
        </h2>
        {done ? (
          <>
            <p data-test="shred-done">{doneWords(project.name, done, bin, true)}</p>
            {done.left.length > 0 && (
              <details className="shred-kept" open>
                <summary>{`${done.left.length} still there, left where ${done.left.length === 1 ? 'it is' : 'they are'}`}</summary>
                <ul className="shred-list">
                  {done.left.map((l) => (
                    <li key={l.path}>
                      <span className="shred-path" title={l.path}>
                        {l.path}
                      </span>
                      <span className="shred-why">{l.why}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {!!done.later?.length && <p className="muted small">{laterWords(done.later.length)}</p>}
            <div className="row end">
              <button className="primary" autoFocus onClick={onClose}>
                Close
              </button>
            </div>
          </>
        ) : partial ? (
          <>
            <p className="shred-stop" data-test="shred-partial">
              {partial.why}
            </p>
            <p className="shred-where" data-test="shred-partial-what">
              {partial.stopped > 0 ? `It stopped ${partial.stopped} helper${partial.stopped === 1 ? '' : 's'} of it. ` : ''}
              {partial.started
                ? `Already removed: ${partial.removed.length} (${partial.removed.filter((r) => r.to === 'bin').length} to the ${bin}, ${partial.removed.filter((r) => r.to === 'gone').length} deleted for good).`
                : SHRED_PARTIAL.nothingYet}
            </p>
            {partial.left.length > 0 && (
              <details className="shred-kept" open data-test="shred-still">
                <summary>Still there</summary>
                <ul className="shred-list">
                  {partial.left.map((l) => (
                    <li key={l.path}>
                      <span className="shred-path" title={l.path}>
                        {l.path}
                      </span>
                      <span className="shred-why">{l.why}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {!!partial.later?.length && <p className="muted small">{laterWords(partial.later.length)}</p>}
            <p className="muted small">
              {SHRED_PARTIAL.tryAgain} {partial.started ? SHRED_PARTIAL.leaveStarted : SHRED_PARTIAL.leaveBefore}
            </p>
            {error && (
              <p className="shred-stop" data-test="shred-error">
                {error}
              </p>
            )}
            <div className="row end">
              <button onClick={() => void leave()} disabled={busy} data-test="shred-leave">
                Leave it
              </button>
              <button className="primary danger" autoFocus onClick={() => void again()} disabled={busy} data-test="shred-again">
                Try again
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="shred-lead" data-test="shred-sure-words">
              {SHRED_ASK.sure(project.name)}
            </p>
            {plan?.refusal && (
              <p className="shred-stop" data-test="shred-refused">
                {plan.refusal}
              </p>
            )}
            {!plan?.refusal && (
              <>
                {notice && (
                  <p className="shred-where" data-test="shred-work">
                    {notice}
                  </p>
                )}
                {!!plan?.blockers.length && (
                  <div className="shred-stop" data-test="shred-blocked">
                    {plan.blockers.map((b) => (
                      <p key={b}>{b}</p>
                    ))}
                  </div>
                )}
                <p className="shred-where" data-test="shred-where">
                  {SHRED_ASK.where(bin)}
                </p>
                <label className="shred-type">
                  <span>
                    Type <strong>{project.name}</strong> to confirm
                  </span>
                  <input
                    value={typed}
                    onChange={(e) => setTyped(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void shred()
                    }}
                    disabled={busy || !!plan?.blockers.length}
                    spellCheck={false}
                    autoComplete="off"
                    autoFocus
                    aria-label={`Type ${project.name} to confirm`}
                    data-test="shred-name"
                  />
                </label>
                <p className="muted small">{SHRED_ASK.background}</p>
              </>
            )}
            {error && (
              <p className="shred-stop" data-test="shred-error">
                {error}
              </p>
            )}
            <div className="row end">
              <button onClick={onClose} disabled={busy} data-test="shred-cancel">
                Cancel
              </button>
              {!plan?.refusal && (
                <button className="primary danger" disabled={!ready} onClick={() => void shred()} data-test="shred-yes">
                  {SHRED_LABEL}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
