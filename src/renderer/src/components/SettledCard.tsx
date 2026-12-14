// A settled card (nothing waits on you): one dimmed line, "✓ <who> · <what> · <how it ended>", with
// Show to read the card itself below it, read-only. The wording and rules: src/shared/settledCards.ts.
// Used for answered, dismissed and done needs-you cards (AskUser.tsx) and for App Studio review cards
// that were decided or finished (StudioReviewCard.tsx). Kept free of the app's API so tests can render it.
// `wrap`: the line may take more than one row, so its ending is never cut off (a restart card's
// "Chosen on your phone: Restart now" on a narrow phone).

import { useState, type ReactNode } from 'react'
import type { SettledLine } from '../../../shared/settledCards'
import { CardDismissSlot, NoCardDismiss } from './CardDismissSlot'
import '../ask.css'
import '../research.css'

export default function SettledCard({ line, children, startOpen = false, forceOpen = false, wrap = false }: { line: SettledLine; children: ReactNode; startOpen?: boolean; forceOpen?: boolean; wrap?: boolean }) {
  const [open, setOpen] = useState(startOpen)
  const shown = open || forceOpen
  return (
    <div className="settled-card" data-card-state="settled">
      <div className={`ask-card answered pa-closed${shown ? ' open' : ''}${wrap ? ' pa-closed-wrap' : ''}`}>
        <div className="pa-closed-line">
          <button type="button" className="pa-closed-row" aria-expanded={shown} onClick={() => setOpen(!shown)} title={shown ? 'Hide this card' : 'Show this card'}>
            <span className="pa-need-check">✓</span>
            <span className="pa-closed-text" data-settled-outcome={line.outcome}>
              <strong>{line.who}</strong> · {line.what} · {line.outcome}
            </span>
            <span className="pa-closed-toggle">{shown ? 'Hide ▾' : 'Show ▸'}</span>
          </button>
          {/* Dismiss at the end of the line, inside the card's box (CardDismiss.tsx). */}
          <CardDismissSlot />
        </div>
      </div>
      {/* The card read-only under its line: its Dismiss is the line's, not a second one in here. */}
      {shown && (
        <div className="settled-body">
          <NoCardDismiss>{children}</NoCardDismiss>
        </div>
      )}
    </div>
  )
}
