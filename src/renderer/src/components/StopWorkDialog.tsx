// Right after a Stop (src/main/stopWork.ts): "Remove everything this work did?"
// It lists exactly what would go, grouped (file changes not committed yet, chat
// messages and cards, Next steps it added, drafts, saved transcripts and
// reports), each with a tick box; things that can't go safely are shown, never
// ticked. "Keep everything" is just as easy, and closing the dialog keeps it
// all too. Nothing is removed without pressing Remove.
//
// After removing: a small note with Undo, for a while (or until you send that
// project a new message).
//
// Also (src/shared/stopUndo.ts; the Evani Bible's REPO-25): before a Stop that would end several helpers or one that
// has worked a while, "Stop 2 running helpers?" with Stop and Cancel (Cancel focused); and after any Stop of helpers,
// an Undo bar for a minute that carries them back on (the Remove dialog has the same Undo).

import { useEffect, useMemo, useRef, useState } from 'react'
import { REMOVAL_GROUPS, removable, removeButtonText, removedText, undoneText, type StopOffer } from '../../../shared/stopWork'
import { stopUndoText, undoOpen, type StopUndoView } from '../../../shared/stopUndo'
import { api, errorText } from '../util'
import { dismissStopUndo, noteOffer, reloadChat, undoStop, useStopAsking, useStopOffers, useStopUndos } from '../workStore'
import '../work.css'

function OfferDialog({ offer, undo }: { offer: StopOffer; undo?: StopUndoView }) {
  const can = useMemo(() => removable(offer), [offer])
  const [ticked, setTicked] = useState<Set<string>>(() => new Set(can.map((i) => i.id)))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => setTicked(new Set(removable(offer).map((i) => i.id))), [offer.id])

  const keep = async () => {
    setBusy(true)
    try {
      noteOffer(await api.keepStoppedWork(offer.id))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    setBusy(true)
    setError('')
    try {
      noteOffer(await api.removeStoppedWork(offer.id, [...ticked]))
      await reloadChat(offer.projectId)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  // Stopped by mistake: Undo carries the helpers back on and keeps everything (nothing is removed).
  const undoStopNow = async () => {
    if (!undo) return
    setBusy(true)
    setError('')
    try {
      await undoStop(undo.id) // answers this question Keep too
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const toggle = (id: string) =>
    setTicked((t) => {
      const next = new Set(t)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  return (
    <div className="modal-backdrop">
      <div className="modal stop-work" data-test="stop-work" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Stopped. Remove everything this work did?</h2>
        <p className="small">
          {offer.title} in <strong>{offer.projectName}</strong> has stopped for good. You can remove what it did, so it’s as if it never happened, or keep
          it all. Untick anything you want to keep.
        </p>
        <div className="stop-work-list">
          {REMOVAL_GROUPS.map((g) => {
            const items = offer.items.filter((i) => i.group === g.id)
            if (!items.length) return null
            return (
              <div key={g.id} className="stop-work-group">
                <div className="stop-work-group-title">{g.title}</div>
                {items.map((item) => (
                  <label key={item.id} className={`stop-work-item${item.kept ? ' kept' : ''}`} title={item.detail ?? item.kept ?? ''}>
                    <input type="checkbox" checked={!item.kept && ticked.has(item.id)} disabled={!!item.kept || busy} onChange={() => toggle(item.id)} />
                    <span>
                      <span className="stop-work-label">{item.label}</span>
                      {item.kept ? <span className="muted small">Kept: {item.kept}</span> : item.detail ? <span className="muted small">{item.detail}</span> : null}
                    </span>
                  </label>
                ))}
              </div>
            )
          })}
        </div>
        {offer.notes.map((n) => (
          <p key={n} className="muted small">
            {n}
          </p>
        ))}
        <p className="muted small">A recovery copy is kept for a week, and you can undo this for a while afterwards.</p>
        {error && <div className="error-line">{error}</div>}
        <div className="row end">
          {undo && (
            <button onClick={() => void undoStopNow()} disabled={busy} data-test="stop-offer-undo" title="Stopped by mistake? Undo carries them back on where they left off, and keeps everything.">
              Undo the Stop
            </button>
          )}
          <span className="spacer" />
          <button onClick={() => void keep()} disabled={busy} data-test="stop-keep">
            Keep everything
          </button>
          <button className="primary danger" onClick={() => void remove()} disabled={busy || !ticked.size} data-test="stop-remove">
            {busy ? 'Removing…' : removeButtonText(ticked.size)}
          </button>
        </div>
      </div>
    </div>
  )
}

function UndoNote({ offer }: { offer: StopOffer }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [hidden, setHidden] = useState(false)
  if (hidden || !offer.removal) return null
  const undo = async () => {
    setBusy(true)
    setError('')
    try {
      noteOffer(await api.undoRemoval(offer.id))
      await reloadChat(offer.projectId)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="stop-work-note" data-test="stop-undo">
      <span>
        <strong>{offer.projectName}:</strong> {removedText(offer.removal)}
      </span>
      {offer.removal.kept.length > 0 && (
        <span className="muted small" title={offer.removal.kept.map((k) => `${k.label}: ${k.why}`).join('\n')}>
          (what was kept)
        </span>
      )}
      <button onClick={() => void undo()} disabled={busy}>
        {busy ? 'Undoing…' : 'Undo'}
      </button>
      <button className="icon-button small" title="Hide" onClick={() => setHidden(true)}>
        ✕
      </button>
      {error && <span className="work-error">{error}</span>}
    </div>
  )
}

// "Stop 2 running helpers?": Stop and Cancel, Cancel focused (Enter or Esc cancels; only a click on Stop stops).
function StopConfirmDialog() {
  const asking = useStopAsking()
  const cancelRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (asking) cancelRef.current?.focus()
  }, [asking])
  if (!asking) return null
  const { confirm, answer } = asking
  return (
    <div
      className="modal-backdrop stop-confirm-backdrop"
      onMouseDown={() => answer(false)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          answer(false)
        }
      }}
    >
      <div className="modal stop-confirm" role="alertdialog" aria-modal="true" aria-labelledby="stop-confirm-title" data-test="stop-confirm" onMouseDown={(e) => e.stopPropagation()}>
        <h2 id="stop-confirm-title">{confirm.title}</h2>
        <p className="small">{confirm.body}</p>
        <div className="row end">
          <button className="primary danger" data-test="stop-confirm-stop" onClick={() => answer(true)}>
            {confirm.confirm}
          </button>
          <button ref={cancelRef} className="primary" data-test="stop-confirm-cancel" autoFocus onClick={() => answer(false)}>
            {confirm.cancel}
          </button>
        </div>
      </div>
    </div>
  )
}

// After a Stop of helpers: "Stopped 2 helpers. Their work so far is kept." with Undo, for a minute.
function StopUndoBar({ view }: { view: StopUndoView }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const open = undoOpen(view, now)
  const left = Math.max(0, Math.ceil((view.until - now) / 1000))
  const undo = async () => {
    setBusy(true)
    setError('')
    try {
      await undoStop(view.id)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  if (view.state === 'open' && !open) return null
  return (
    <div className="stop-work-note stop-undo-bar" data-test="stop-undo-bar" role="status">
      <span className="stop-undo-text" title={view.runs.map((r) => r.task).join('\n')}>
        <strong>{view.projectName}:</strong> {stopUndoText(view)}
      </span>
      {view.state === 'open' && (
        <>
          <button className="primary" onClick={() => void undo()} disabled={busy} data-test="stop-undo" title="Bring them back: they carry on where they left off, and their threads leave Archived">
            {busy ? 'Undoing…' : 'Undo'}
          </button>
          <span className="muted small stop-undo-left">{left}s</span>
          <button className="icon-button small" title="Hide (each thread keeps Carry on in Threads › Archived)" onClick={() => void dismissStopUndo(view.id).catch(() => {})}>
            ✕
          </button>
        </>
      )}
      {error && <span className="work-error">{error}</span>}
    </div>
  )
}

export default function StopWorkDialog() {
  const offers = useStopOffers()
  const [undone, setUndone] = useState<StopOffer | null>(null)
  // A note after Undo, for a few seconds.
  useEffect(() => {
    const latest = offers.find((o) => o.state === 'undone' && o.undo && Date.now() - o.undo.at < 8000)
    if (latest) setUndone(latest)
  }, [offers])
  useEffect(() => {
    if (!undone) return
    const t = setTimeout(() => setUndone(null), 8000)
    return () => clearTimeout(t)
  }, [undone])
  // Undo ends by itself: look again once a minute.
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000)
    return () => clearInterval(t)
  }, [])

  const open = offers.find((o) => o.state === 'offered')
  const removed = offers.filter((o) => o.state === 'removed' && (o.undoUntil ?? 0) > Date.now())
  const undos = useStopUndos()
  const openUndo = open ? undos.find((u) => u.projectId === open.projectId && undoOpen(u, Date.now())) : undefined
  return (
    <>
      {open && <OfferDialog key={open.id} offer={open} undo={openUndo} />}
      <StopConfirmDialog />
      {undos.length > 0 && (
        <div className="stop-work-notes stop-undos">
          {undos.map((u) => (
            <StopUndoBar key={u.id} view={u} />
          ))}
        </div>
      )}
      {(removed.length > 0 || undone) && (
        <div className="stop-work-notes">
          {removed.map((o) => (
            <UndoNote key={o.id} offer={o} />
          ))}
          {undone?.undo && (
            <div className="stop-work-note">
              <span>
                <strong>{undone.projectName}:</strong> {undoneText(undone.undo)}
              </span>
            </div>
          )}
        </div>
      )}
    </>
  )
}
