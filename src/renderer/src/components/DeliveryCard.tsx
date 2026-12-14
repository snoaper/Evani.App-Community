// A delivery card (ASK-21): the orchestrator (or a helper) handed the owner a finished file with deliver_file
// (src/shared/deliveryCard.ts, src/main/deliveryCardCore.ts). The ready card's look: the file's name, the plain next
// step, "Open folder" (Explorer with the file selected), and the full path only in the closed Details. A file that is
// gone says so; its button then opens the nearest folder still there, or is off. Nothing is opened, run or moved.

import { useEffect, useState } from 'react'
import { DELIVERY_BUTTON, UNKNOWN_WORDS, deliveryHeadline, deliveryState, missingWords, type DeliveryCard as Card, type DeliveryStatus } from '../../../shared/deliveryCard'
import { api, errorText } from '../util'
import { onPhone } from '../onPhone'
import '../ask.css'
import { CardDismissSlot } from './CardDismissSlot'

export default function DeliveryCard({ card }: { card: Card }) {
  const [status, setStatus] = useState<DeliveryStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const phone = onPhone()

  const check = () =>
    api
      .deliveryStatus(card.projectId, card.id)
      .then(setStatus)
      .catch(() => undefined)
  useEffect(() => {
    if (!phone) void check()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card.id, card.projectId, phone])

  const missing = status?.state === 'missing' ? status : null
  const off = busy || status?.state === 'unknown' || (missing !== null && !missing.nearest)

  const open = async () => {
    if (off) return
    setBusy(true)
    setError(null)
    try {
      const r = await api.deliveryReveal(card.projectId, card.id)
      if (!r.ok) setError(r.why)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
      void check()
    }
  }

  const headline = deliveryHeadline(card, status)
  return (
    <div className={`ask-card ${missing ? 'answered' : 'ready pending'} delivery-card`} data-testid="delivery-card">
      <div className="ask-card-head">
        <CardDismissSlot />
        <span className="ask-card-icon">{missing ? '!' : '✓'}</span>
        <span className="ask-card-who" title={headline}>
          <strong>{card.name}</strong> · {deliveryState(card, status)}
        </span>
      </div>
      {card.note && <div className="ask-card-question">{card.note}</div>}
      <div className="ask-card-ready-lines">
        <div className="ask-card-ready-line">
          <span className="ask-card-ready-label">Next step</span>
          <span data-testid="delivery-next">{card.next}</span>
        </div>
      </div>
      {missing && (
        <div className="muted small" role="status" data-testid="delivery-missing">
          {missingWords(missing, card.folder)}
        </div>
      )}
      {status?.state === 'unknown' && <div className="muted small">{UNKNOWN_WORDS}</div>}
      {phone ? null : (
        <div className="ask-card-ready-actions">
          <button
            type="button"
            className="primary"
            data-testid="delivery-open-folder"
            disabled={off}
            title={missing ? 'Open the nearest folder that is still there' : 'Show the file in its folder'}
            onClick={() => void open()}
          >
            {DELIVERY_BUTTON}
          </button>
        </div>
      )}
      {error && (
        <div className="error-line" role="alert">
          {error}
        </div>
      )}
      <details className="ask-card-original" data-testid="delivery-details">
        <summary>Details</summary>
        <div className="ask-card-context delivery-path">{card.path}</div>
      </details>
    </div>
  )
}
