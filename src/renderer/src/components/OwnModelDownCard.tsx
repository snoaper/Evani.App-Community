// The project's own model can't be reached (src/shared/ownModel.ts, src/main/chat.ts): why, in plain
// words, and two ways on, both only when you press them:
//   Try again (recommended)           checks the model again and starts the chat once it answers
//   Switch this project to Claude     the project goes back to Claude, with a fresh conversation
// Nothing switches to Claude by itself. Once the model answers, the card says so and its buttons go.

import { useState } from 'react'
import type { OwnModelDownCard as Card } from '../../../shared/types'
import { api, errorText } from '../util'
import { openChat } from '../chatStore'
import { phoneCardAct } from '../phoneCalls'
import { onPhone } from '../onPhone'
import '../ask.css'
import { CardDismissSlot } from './CardDismissSlot'

export default function OwnModelDownCard({ card }: { card: Card }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const tryAgain = () =>
    act(async () => {
      if (onPhone()) await phoneCardAct(card.projectId, { kind: 'own-model', action: 'retry' })
      else await api.restartChat(card.projectId)
      await openChat(card.projectId)
    })
  const toClaude = () =>
    act(async () => {
      if (onPhone()) await phoneCardAct(card.projectId, { kind: 'own-model', action: 'claude' })
      else await api.setProjectChatProvider(card.projectId, null)
      await openChat(card.projectId).catch(() => {})
    })

  if (card.resolved === 'ready')
    return (
      <div className="ask-card answered" data-test="own-model-down">
        <div className="ask-card-head">
          <CardDismissSlot />
          <span className="ask-card-who">{card.name} is answering again.</span>
        </div>
      </div>
    )
  return (
    <div className="ask-card pending" data-test="own-model-down">
      <div className="ask-card-head">
        <CardDismissSlot />
        <span className="ask-card-icon">!</span>
        <span className="ask-card-who">Can’t reach {card.name}</span>
      </div>
      <div className="ask-card-summary">{card.reason}</div>
      <div className="ask-card-summary">This project runs on your own model, so the chat waits. Your messages wait too; nothing goes to Claude unless you switch.</div>
      <div className="row safeguard-actions">
        <button className="primary recommended" disabled={busy} onClick={() => void tryAgain()} data-test="own-model-retry">
          Try again
          <span className="rec-badge">Recommended</span>
        </button>
        <button disabled={busy} onClick={() => void toClaude()} data-test="own-model-to-claude">
          Switch this project to Claude
        </button>
      </div>
      <div className="rec-why">
        <strong>Recommended:</strong> start your model first, then try again, so the project keeps running on it.
      </div>
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}
