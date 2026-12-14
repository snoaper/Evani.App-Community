// The paid-model card's body (AskUser.tsx, source 'modeluse'): each choice a helper gave, with its model,
// its own estimate, what it means for the result and how many tries it may take, next to your Evani credit
// balance (read live). Approve stays off while the balance is below that choice's estimate; then Buy credits
// (the existing Evani Cloud credits line and its window) shows instead. Only your own click approves.
// Text rules: plain words, no code, file names or version numbers.

import { useEffect, useState } from 'react'
import { parseCloudStatus, type EvaniCloudStatus } from '../../../shared/evaniCloud'
import { creditText, modelUseApproveBlock, MODEL_USE_DENY, type ModelUseCard as Card } from '../../../shared/modelUse'
import { api } from '../util'
import { deviceMayAct } from '../onPhone'
import { CloudCreditsView } from './CloudCreditsLine'

export default function ModelUseCard({ card, pending, busy, pressedClass, onApprove, onDeny }: { card: Card; pending: boolean; busy: boolean; pressedClass: (i: number) => string; onApprove: (i: number) => void; onDeny: () => void }) {
  const [status, setStatus] = useState<EvaniCloudStatus | null>(null)
  const [buying, setBuying] = useState(false)
  const load = () => {
    if (typeof api.evaniCloudStatus !== 'function') return
    api
      .evaniCloudStatus()
      .then((raw) => setStatus(parseCloudStatus(raw)))
      .catch(() => {})
  }
  useEffect(() => {
    if (!pending) return
    load()
    // Back from buying credits (or another window): read the balance again, unless the Buy window is open.
    const focus = () => {
      if (!buying) load()
    }
    window.addEventListener('focus', focus)
    return () => window.removeEventListener('focus', focus)
  }, [pending, buying])
  const live = status?.wallet.state === 'available' ? status.wallet.availableCredits : null
  const balance = status ? live : card.balance
  const mayAct = deviceMayAct()
  const short = card.options.some((o) => !!modelUseApproveBlock(o, balance))
  return (
    <div className="model-use" data-test="model-use-card">
      <div className="model-use-balance muted small" data-test="model-use-balance">
        {typeof balance === 'number' ? `Your Evani credits: ${creditText(balance)}` : 'Your Evani credit balance can’t be read right now.'}
      </div>
      <ol className="model-use-options">
        {card.options.map((o, i) => {
          const block = modelUseApproveBlock(o, balance)
          return (
            <li key={i} className="model-use-option" data-test="model-use-option">
              <div className="model-use-name">
                <strong>{o.label}</strong>
                <span className="muted"> · about {creditText(o.estimateCredits)} credits (the helper’s estimate)</span>
                {card.recommended === i && <span className="rec-badge">Recommended</span>}
              </div>
              <div className="small">{o.quality}</div>
              <div className="small muted">{o.attempts}</div>
              {o.listPrice && <div className="small muted">List price: {o.listPrice}</div>}
              {pending && mayAct && (
                <div className="model-use-actions">
                  <button type="button" className={['primary', pressedClass(i)].filter(Boolean).join(' ')} disabled={busy || !!block} title={block ?? 'Allow this one use'} onClick={() => onApprove(i)}>
                    Approve {i + 1}
                  </button>
                  {block && <span className="small muted">{block}</span>}
                </div>
              )}
            </li>
          )
        })}
      </ol>
      {pending && mayAct && (
        <div className="model-use-actions">
          <button type="button" className={pressedClass(card.options.length) || undefined} disabled={busy} onClick={onDeny}>
            {MODEL_USE_DENY}
          </button>
        </div>
      )}
      {pending && short && (
        <CloudCreditsView
          status={status}
          mayBuy={mayAct}
          onPaid={load}
          onBuyingChange={(open) => {
            setBuying(open)
            if (!open) load()
          }}
        />
      )}
    </div>
  )
}
