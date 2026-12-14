// The chat's one line for finished work waiting for Restart & update (src/shared/restartFold.ts):
// "3 changes are finished and waiting for Restart & update", Restart & update now, and a Show
// toggle listing their titles (each opens its thread; Dismiss closes one). The list is the one
// "What's in this update" shows too (src/shared/pendingWork.ts). Ready cards you set to wait
// are part of it and come back as normal cards once the new Evani.App runs. Used in the desktop
// chat and the phone's chat (both draw the chat with ChatMessages.tsx). RestartFoldView takes
// props only, so tests and screenshots can render it.

import { useEffect, useState } from 'react'
import { foldSummary, type FoldContext } from '../../../shared/restartFold'
import type { PendingWorkItem } from '../../../shared/pendingWork'
import { clearAskFocus, dismissAsk, useAskFocus } from '../askStore'
import { dismissPendingWork } from '../pendingWorkStore'
import { openRestartAnyway, useUpdatePending } from '../updatePendingStore'
import '../ask.css'
import '../research.css'

export function RestartFoldView({
  waiting,
  ctx,
  open,
  onToggle,
  onRestart,
  onOpenThread,
  onDismiss
}: {
  waiting: readonly PendingWorkItem[]
  ctx?: FoldContext
  open: boolean
  onToggle: () => void
  onRestart: () => void
  onOpenThread: (r: PendingWorkItem) => void
  onDismiss: (r: PendingWorkItem) => Promise<void> | void
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const sum = foldSummary(
    waiting.map((r) => ({ id: r.key, title: r.title, endedAt: r.endedAt })),
    ctx
  )
  return (
    <div className="restart-fold" data-card-state="restart-fold" data-count={sum.count}>
      <div className={`ask-card answered pa-closed restart-fold-card${open ? ' open' : ''}`}>
        <div className="restart-fold-row">
          <button type="button" className="pa-closed-row restart-fold-main" aria-expanded={open} onClick={onToggle} title={open ? 'Hide the list' : 'Show which changes are waiting'}>
            <span className="pa-need-check">↻</span>
            <span className="pa-closed-text">{sum.line}</span>
            <span className="pa-closed-toggle">{open ? 'Hide ▾' : 'Show ▸'}</span>
          </button>
          <button type="button" className="restart-fold-now" title="Open Restart & update, to run Evani.App with these changes" onClick={onRestart}>
            Restart &amp; update now
          </button>
        </div>
        {open && (
          <div className="restart-fold-body">
            {sum.note && <div className="restart-fold-note">{sum.note}</div>}
            <ul className="restart-fold-list">
              {waiting.map((r) => (
                <li key={r.key} data-fold-ask={r.cardIds[0] ?? r.key}>
                  <button type="button" className="text-button restart-fold-title" title="Show this thread in Threads" onClick={() => onOpenThread(r)}>
                    {r.title}
                  </button>
                  <button
                    type="button"
                    className="text-button restart-fold-dismiss"
                    disabled={busy === r.key}
                    title="Take it off this list (it still goes in with the next Restart & update)"
                    onClick={async () => {
                      setBusy(r.key)
                      try {
                        await onDismiss(r)
                      } finally {
                        setBusy(null)
                      }
                    }}
                  >
                    Dismiss
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  )
}

let listOpen = false // Show / Hide survives the line being scrolled out of the chat's view (VirtualList.tsx)

export default function RestartFold({ waiting }: { waiting: readonly PendingWorkItem[] }) {
  const update = useUpdatePending()
  const ctx: FoldContext = { updatePending: update ? update.pending : null, runningBuiltAt: update?.runningBuiltAt, startedAt: update?.startedAt }
  const [open, setOpen] = useState(listOpen)
  // Shown from a tag, a notification or Threads, for a card that waits in here: open the list.
  const focus = useAskFocus()
  useEffect(() => {
    if (!focus || !waiting.some((w) => w.cardIds.includes(focus))) return
    setOpen((listOpen = true))
    clearAskFocus(focus)
  }, [focus, waiting])
  return (
    <RestartFoldView
      waiting={waiting}
      ctx={ctx}
      open={open}
      onToggle={() => setOpen((listOpen = !open))}
      onRestart={openRestartAnyway}
      onOpenThread={(r) => window.dispatchEvent(new CustomEvent('vibedeck:show-thread', { detail: { projectId: r.projectId, agentId: r.agentId } }))}
      onDismiss={(r) => dismissPendingWork(r, dismissAsk)}
    />
  )
}
