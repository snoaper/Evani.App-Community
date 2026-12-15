// EVANI AI's Disk clean-up, inline in its chat: posted when its disk_scan tool looks at every project
// (src/main/diskClean.ts), it is the very same view as EVANI AI's Disk clean-up tab (DiskAllProjectsPanel.tsx):
// the same cards, project rows and counts, Check again, each project's own list with its tick boxes, and one confirm
// for ticks in several projects. The AI only reads: it never sees or sets the ticks, and nothing goes without your
// tick and your click on that confirm. Only the newest of these cards in the chat is open; earlier ones fold away
// (each can be opened again) so the chat never runs several live copies.
// On the paired phone (src/shared/phoneDisk.ts; the owner, 2026-11-17: every card answerable on the phone) it is the same
// view, with the same ticks and the same confirm: its calls name this card, and the PC refuses them once a newer card is
// there. Only "Open the tab" and a row's "Show in folder" (the PC's own window and File Explorer) stay off the phone.

import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from 'react'
import { ASSISTANT_ID } from '../../../shared/assistant'
import { onPhone } from '../onPhone'
import { phoneDiskCard } from '../phoneCalls'
import '../disk.css'
import { CardDismissSlot } from './CardDismissSlot'

const DiskAllProjectsPanel = lazy(() => import('./DiskAllProjectsPanel'))

// The cards shown now, so each knows whether it is the newest.
const shown = new Map<string, number>()
const listeners = new Set<() => void>()
let newestId = ''
const recompute = () => {
  let best = ''
  let at = -Infinity
  for (const [id, t] of shown) if (t > at || (t === at && id > best)) [best, at] = [id, t]
  if (best === newestId) return
  newestId = best
  for (const l of listeners) l()
}
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

export default function DiskAllChatCard({ id, at }: { id: string; at: number }) {
  useEffect(() => {
    shown.set(id, at)
    recompute()
    return () => {
      shown.delete(id)
      recompute()
    }
  }, [id, at])
  const newest = useSyncExternalStore(subscribe, () => newestId) === id
  const [open, setOpen] = useState<boolean | null>(null) // null: open when it is the newest
  const isOpen = open ?? newest
  const openTab = () => window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId: ASSISTANT_ID, tab: 'disk' } }))
  const phone = onPhone()
  // The phone's calls name the newest card (the open one). Set while drawing, before the view inside makes its first call.
  if (phone && newest) phoneDiskCard(id)

  return (
    <section className={`disk-chat${isOpen ? ' open' : ''}`} data-testid="disk-chat" aria-label="Disk clean-up, all projects">
      <header className="disk-chat-head">
        <CardDismissSlot />
        <span className="disk-chat-title">Disk clean-up · all projects</span>
        <span className="disk-chat-actions">
          {!phone && (
            <button type="button" className="link" onClick={openTab} data-testid="disk-chat-tab">
              Open the tab
            </button>
          )}
          <button type="button" className="link" onClick={() => setOpen(!isOpen)} aria-expanded={isOpen} data-testid="disk-chat-toggle">
            {isOpen ? 'Hide' : 'Show'}
          </button>
        </span>
      </header>
      {isOpen ? (
        <div className="disk-chat-body">
          <Suspense fallback={<p role="status" className="muted">Loading disk usage…</p>}>
            <DiskAllProjectsPanel visible={newest || !phone} embedded />
          </Suspense>
        </div>
      ) : (
        <p className="disk-chat-folded muted">{newest ? 'Hidden. Show it again to tick what goes.' : 'An earlier look: the newest is further down.'}</p>
      )}
    </section>
  )
}
