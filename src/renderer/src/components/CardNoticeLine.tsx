// The line a card shows when an open button couldn't open what it points at (or opened it with something
// worth knowing): plain words and at most a way or two on (cardOpen.ts). Reuses the card's own error line
// and buttons; the words wrap, the buttons wrap under them in a narrow card.

import { useState } from 'react'
import type { CardNotice } from '../cardOpen'
import { errorText } from '../util'

export default function CardNoticeLine({ notice, onChange }: { notice: CardNotice | null; onChange: (next: CardNotice | null) => void }) {
  const [busy, setBusy] = useState<string | null>(null)
  if (!notice) return null
  return (
    <div className={`card-notice ${notice.tone === 'stuck' ? 'error-line' : 'muted small'}`} role={notice.tone === 'stuck' ? 'alert' : 'status'}>
      <span className="card-notice-text">{busy ?? notice.message}</span>
      {!!notice.actions?.length && (
        <span className="card-notice-actions">
          {notice.actions.map((a) => (
            <button
              key={a.label}
              type="button"
              disabled={!!busy}
              title={a.title}
              onClick={async () => {
                setBusy(a.busy ?? 'Working on it…')
                try {
                  onChange(await a.run())
                } catch (e) {
                  onChange({ tone: 'stuck', message: errorText(e) })
                } finally {
                  setBusy(null)
                }
              }}
            >
              {a.label}
            </button>
          ))}
        </span>
      )}
    </div>
  )
}
