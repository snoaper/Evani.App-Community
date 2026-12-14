// Move a running job to the owner's other PC (docs/job-handoff.md; src/main/jobHandoff.ts): the icon in the job's own
// row, the list of PCs when there is more than one, the box that confirms by itself after 30 seconds, and the row's
// line while it moves, once it has moved, or when it couldn't (with Keep it here / Take it back).
//
// The icon is there only while a PC can take the job now (the main process asks the sync engine: linked, synced, open,
// same version and account, its jobs switch on); it comes and goes with the link, with no reload.

import { useCallback, useEffect, useRef, useState } from 'react'
import { HANDOFF_CONFIRM_MS, HANDOFF_LABEL, HANDOFF_POLL_MS, countdownText, handoffBoxText, type HandoffPc, type HandoffView } from '../../../shared/jobHandoff'
import { api, errorText } from '../util'
import { onPhone } from '../onPhone'
import { MoveToPcIcon } from './ChatIcons'
import '../jobHandoff.css'

export interface HandoffState {
  pcs: HandoffPc[]
  moves: HandoffView[]
}
export interface HandoffJob {
  key: string // the request's group id
  title: string
  asked: string
  submissionId: string
  runIds: string[]
}

// A page without these calls (a stand-in, an older bridge): no icon, no line, nothing asked.
const bridged = (): boolean => typeof api?.jobHandoffState === 'function' && typeof api.onJobHandoff === 'function' && typeof api.onProjectSync === 'function'

const OPEN = new Set(['pending', 'packing', 'offered', 'moving'])

// The project's PCs that can take a job now, and its moves: fresh on every change and every few seconds.
export function useJobHandoff(projectId: string): { state: HandoffState; reload: () => void } {
  const [state, setState] = useState<HandoffState>({ pcs: [], moves: [] })
  const latest = useRef(0)
  const reload = useCallback(() => {
    if (onPhone() || !bridged()) return // the paired phone has none of this: the PC's window does it
    const mine = ++latest.current
    api
      .jobHandoffState(projectId)
      .then((s) => {
        // Whatever comes back, the row gets two lists (an empty answer: no icon, no line).
        if (mine === latest.current) setState({ pcs: Array.isArray(s?.pcs) ? s.pcs : [], moves: Array.isArray(s?.moves) ? s.moves : [] })
      })
      .catch(() => {
        if (mine === latest.current) setState({ pcs: [], moves: [] })
      })
  }, [projectId])
  useEffect(() => {
    setState({ pcs: [], moves: [] })
    if (onPhone() || !bridged()) return
    reload()
    const offA = api.onJobHandoff((id) => id === projectId && reload())
    const offB = api.onProjectSync((id) => id === projectId && reload())
    const timer = window.setInterval(reload, HANDOFF_POLL_MS)
    return () => {
      latest.current++
      offA()
      offB()
      window.clearInterval(timer)
    }
  }, [projectId, reload])
  return { state, reload }
}

// How long the box waits before it confirms by itself (a test can shorten it).
const confirmMs = (): number => {
  const v = Number((globalThis as { __evaniHandoffConfirmMs?: unknown }).__evaniHandoffConfirmMs)
  return Number.isFinite(v) && v > 0 ? v : HANDOFF_CONFIRM_MS
}

export function JobHandoff({ projectId, job, working, handoff }: { projectId: string; job: HandoffJob; working: boolean; handoff: { state: HandoffState; reload: () => void } }) {
  const { state, reload } = handoff
  const move = state.moves.find((m) => m.jobKey === job.key)
  const moving = !!move && (OPEN.has(move.phase) || move.phase === 'moved')
  const [menu, setMenu] = useState(false)
  const [ask, setAsk] = useState<HandoffPc | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const showIcon = working && !moving && state.pcs.length > 0
  // A PC that went away while its list or box was open: they close (the icon is gone too).
  useEffect(() => {
    if (!showIcon) setMenu(false)
    if (ask && !state.pcs.some((p) => p.n === ask.n && p.name === ask.name)) setAsk(null)
  }, [showIcon, ask, state.pcs])

  const start = async (pc: HandoffPc) => {
    setAsk(null)
    setBusy(true)
    setError('')
    try {
      await api.jobHandoffStart(projectId, job, pc.n)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
      reload()
    }
  }
  const cancel = async () => {
    setBusy(true)
    try {
      await api.jobHandoffCancel(projectId, job.key)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
      reload()
    }
  }
  const stop = (e: { stopPropagation(): void }) => e.stopPropagation()
  const one = state.pcs.length === 1 ? state.pcs[0] : null
  const label = one ? HANDOFF_LABEL.icon(one.name) : HANDOFF_LABEL.iconMany

  return (
    <>
      {move && (
        <div className={`job-handoff-line ${move.phase}`} data-test="job-handoff-line" data-phase={move.phase} role="status" onClick={stop}>
          <span className="job-handoff-text" title={move.line}>{move.line}</span>
          {move.canCancel && (
            <button className="text-button thread-action" data-test="job-handoff-keep" disabled={busy} title="Don’t move it: it carries on here" onClick={() => void cancel()}>
              {HANDOFF_LABEL.keep}
            </button>
          )}
          {move.canTakeBack && (
            <button className="text-button thread-action" data-test="job-handoff-take-back" disabled={busy}
              title={`Ask ${move.name} to give it back. It comes back only if it hasn’t started there yet.`} onClick={() => void cancel()}>
              {HANDOFF_LABEL.takeBack}
            </button>
          )}
        </div>
      )}
      {error && !move && <div className="job-handoff-line failed" role="alert" data-test="job-handoff-error" onClick={stop}><span className="job-handoff-text">{error}</span></div>}
      {showIcon && (
        <span className="job-handoff" onClick={stop}>
          <button className="icon-button small job-handoff-icon" data-test="job-handoff-icon" data-row-item="handoff" aria-label={label} title={label}
            aria-haspopup={one ? 'dialog' : 'menu'} aria-expanded={one ? !!ask : menu} disabled={busy}
            onClick={() => (one ? setAsk(one) : setMenu((m) => !m))}>
            <MoveToPcIcon title={label} />
          </button>
          {menu && !one && (
            <span className="job-handoff-menu" role="menu" data-test="job-handoff-menu">
              <span className="job-handoff-menu-head">Move this job to</span>
              {state.pcs.map((p) => (
                <button key={p.n} role="menuitem" className="job-handoff-pc" data-test="job-handoff-pc" onClick={() => (setMenu(false), setAsk(p))}>
                  {p.name}
                </button>
              ))}
            </span>
          )}
        </span>
      )}
      {ask && <HandoffBox task={job.title} pc={ask} onYes={() => void start(ask)} onNo={() => setAsk(null)} />}
    </>
  )
}

// The confirmation box: it confirms by itself when the time runs out. "Don't move" only closes it: the work carries on.
function HandoffBox({ task, pc, onYes, onNo }: { task: string; pc: HandoffPc; onYes: () => void; onNo: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [total] = useState(confirmMs)
  const [left, setLeft] = useState(total)
  const done = useRef(false)
  const yes = useRef(onYes)
  yes.current = onYes
  useEffect(() => {
    const d = ref.current
    if (d && !d.open) {
      try {
        d.showModal()
      } catch {
        d.setAttribute('open', '')
      }
    }
    const until = Date.now() + total
    const timer = window.setInterval(() => {
      const ms = until - Date.now()
      setLeft(ms)
      if (ms <= 0 && !done.current) {
        done.current = true
        window.clearInterval(timer)
        yes.current()
      }
    }, 250)
    return () => window.clearInterval(timer)
  }, [total])
  const answer = (move: boolean) => {
    if (done.current) return
    done.current = true
    if (move) onYes()
    else onNo()
  }
  return (
    <dialog ref={ref} className="job-handoff-box" data-test="job-handoff-box" aria-labelledby="job-handoff-box-title" onClick={(e) => e.stopPropagation()}
      onCancel={(e) => {
        e.preventDefault()
        answer(false)
      }}>
      <h2 id="job-handoff-box-title">Move to {pc.name}?</h2>
      <p>{handoffBoxText(task, pc.name)}</p>
      <p className="job-handoff-count" data-test="job-handoff-count">{countdownText(left)}</p>
      <div className="job-handoff-buttons">
        <button data-test="job-handoff-no" onClick={() => answer(false)} title="Close this: nothing changes and the work carries on here">{HANDOFF_LABEL.dontMove}</button>
        <button className="primary" data-test="job-handoff-yes" autoFocus onClick={() => answer(true)}>{HANDOFF_LABEL.moveNow}</button>
      </div>
    </dialog>
  )
}
