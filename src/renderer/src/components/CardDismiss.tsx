// Dismiss, the one control every card in a chat has (src/shared/cardDismiss.ts; the owner, 2026-11-17: "we need to be
// able to dimiss all cards"). Same look and place on every card, on the PC and on the phone: a small "✕ Dismiss" in the
// top-right corner inside the card's own box (the owner, 2026-11-18: "the dismiss needs to be inside the box"), with a
// tooltip saying what it does. It never presses the card's own button: a card that asks something is told "Not now",
// any other card just closes (src/main/cardDismissCore.ts).
//
// Where it goes: DismissableCard (around every card in ChatMessages.tsx) hands the button down; the card puts
// <CardDismissSlot /> in its own head line (the ask-card head, a folded card's line, an Allow card's first line), so the
// head's text and buttons make room for it and nothing overlaps. Only the first slot shows it (a folded card opened
// shows its body without a second one: NoCardDismiss). A card with no slot gets it in its top-right corner, with that
// corner kept clear (cardDismiss.css data-dismiss="corner").

import { useState, type ReactNode } from 'react'
import { CardDismissSlot, CardDismissSlots, NoCardDismiss } from './CardDismissSlot'
import { DISMISS_LABEL, DISMISS_TIPS, dismissOnlyCloses, dismissWayOf } from '../../../shared/cardDismiss'
import type { ChatItem } from '../../../shared/types'
import { api, errorText } from '../util'
import './cardDismiss.css'

export type DismissCall = (itemId: string) => Promise<unknown>

// The default call: the project's chat (the PC window's own call, or the phone's through card.act).
const chatDismiss =
  (projectId: string): DismissCall =>
  async (itemId) => {
    const r = (await api.dismissCard(projectId, itemId)) as { ok?: boolean; why?: string } | undefined
    if (r && r.ok === false) throw new Error(r.why || 'The card could not be dismissed.')
  }

export function CardDismissButton({ item, projectId, onDismiss }: { item: ChatItem; projectId?: string; onDismiss?: DismissCall }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const way = dismissWayOf(item.kind)
  const call = onDismiss ?? (projectId ? chatDismiss(projectId) : undefined)
  if (way === 'none' || !call) return null
  const tip = DISMISS_TIPS[way]
  return (
    <>
      {error && (
        <span className="card-dismiss-error small" role="status" title={error}>
          {error}
        </span>
      )}
      <button
        type="button"
        className="card-dismiss"
        data-test="card-dismiss"
        data-way={way}
        disabled={busy}
        title={error ? `${error} ${tip}` : tip}
        aria-label={`${DISMISS_LABEL} this card. ${tip}`}
        onClick={(e) => {
          e.stopPropagation() // never opens or folds the card it sits in
          setBusy(true)
          setError('')
          call(item.id)
            .catch((err) => setError(errorText(err)))
            .finally(() => setBusy(false))
        }}
      >
        <span aria-hidden="true">✕</span> {DISMISS_LABEL}
      </button>
    </>
  )
}

export { CardDismissSlot, NoCardDismiss }

// A card with its Dismiss inside it. A card that is already settled (answered, decided, closed) keeps the same
// Dismiss: there it only takes it out of the chat.
export default function DismissableCard({ item, projectId, onDismiss, children, askPending }: { item: ChatItem; projectId?: string; onDismiss?: DismissCall; children: ReactNode; askPending?: boolean }) {
  if (dismissWayOf(item.kind) === 'none') return <>{children}</>
  const button = <CardDismissButton item={item} projectId={projectId} onDismiss={onDismiss} />
  return (
    <CardDismissSlots button={button}>
      {(taken) => (
        <div className="card-dismiss-wrap" data-dismiss={taken ? 'inside' : 'corner'} data-settled={dismissOnlyCloses(item, askPending) ? 'true' : undefined}>
          {children}
          {/* No head line took it (a card without one): its top-right corner, inside the card, kept clear. */}
          {!taken && (
            <span className="card-dismiss-corner" data-test="card-dismiss-corner">
              {button}
            </span>
          )}
        </div>
      )}
    </CardDismissSlots>
  )
}
