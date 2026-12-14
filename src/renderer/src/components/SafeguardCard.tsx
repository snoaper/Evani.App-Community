// Claude's safety check stopped a message (src/shared/safeguardBlock.ts): a plain
// card instead of the raw API error. Two ways on, both only when you press them:
//   Start a new session (recommended)  a fresh conversation with a short summary
//                                      of the visible chat (safeguardControl.ts)
//   Try another model                  opens a picker with the next model chosen;
//                                      nothing switches until you press Switch
// Details (closed) holds only the request and message IDs (and the category);
// after Evani.App's own tries, each try's model and IDs. The visible text only
// says how many times it tried (safeguardTriedBody).

import { useState } from 'react'
import { SUGGEST_MODELS, type WorkerModel } from '../../../shared/workers'
import {
  SAFEGUARD_BODY,
  SAFEGUARD_FRESH,
  SAFEGUARD_FRESH_WHY,
  SAFEGUARD_MODEL,
  SAFEGUARD_NEXT,
  SAFEGUARD_NO_RETRY,
  SAFEGUARD_TITLE,
  modelChoiceLabel,
  nextModel,
  safeguardDetails,
  safeguardTriedBody,
  triesOf,
  switchButton,
  switchedText,
  type SafeguardCard as Card
} from '../../../shared/safeguardBlock'
import { api, errorText } from '../util'
import { setChatState } from '../chatStore'
import CardComment from './CardComment'
import NoticeSourceLine from './NoticeSourceLine'
import { phoneCardAct } from '../phoneCalls'
import { onPhone } from '../onPhone'
import '../ask.css'
import { CardDismissSlot } from './CardDismissSlot'

export default function SafeguardCard({ card, projectId, model }: { card: Card; projectId?: string; model?: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [picking, setPicking] = useState(false)
  const [pick, setPick] = useState<WorkerModel>(() => nextModel(model))
  const done = card.state === 'switched'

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
  const phone = onPhone() // on the paired phone the same buttons run the PC's own (card.act)
  const fresh = () =>
    act(async () => {
      if (!projectId) return
      if (phone) {
        // On the paired phone: the PC's own Start a new session (card.act), then the fresh chat.
        await phoneCardAct(projectId, { kind: 'safeguard-fresh' })
        setChatState(projectId, await api.openChat(projectId))
        return
      }
      const { chat } = await api.safeguardFresh(projectId)
      setChatState(projectId, chat)
    })
  const switchModel = () => act(async () => projectId && (phone ? void (await phoneCardAct(projectId, { kind: 'safeguard-model', cardId: card.id, model: pick })) : await api.safeguardSwitchModel(projectId, card, pick)))
  const details = safeguardDetails(card)

  return (
    <div className={`ask-card safeguard-card ${done ? 'answered' : 'pending'}`} data-test="safeguard-card">
      <div className="ask-card-head">
        <CardDismissSlot />
        <span className="ask-card-icon">!</span>
        <span className="ask-card-who">{SAFEGUARD_TITLE}</span>
      </div>
      <div className="ask-card-summary">{triesOf(card) > 0 ? safeguardTriedBody(triesOf(card)) : SAFEGUARD_BODY}</div>
      {card.source && <NoticeSourceLine source={card.source} projectId={projectId} />}
      {done && card.switchedTo ? (
        <div className="muted small">{switchedText(card.switchedTo)}</div>
      ) : (
        <>
          <div className="ask-card-summary">{SAFEGUARD_NEXT}</div>
          <div className="row safeguard-actions">
            <button className="primary recommended" disabled={busy || !projectId} onClick={() => void fresh()} data-test="safeguard-fresh">
              {SAFEGUARD_FRESH}
              <span className="rec-badge">Recommended</span>
            </button>
            <button disabled={busy || !projectId} aria-expanded={picking} onClick={() => setPicking(!picking)} data-test="safeguard-model">
              {SAFEGUARD_MODEL}
            </button>
          </div>
          <div className="rec-why">
            <strong>Recommended:</strong> {SAFEGUARD_FRESH_WHY}
          </div>
          {picking && (
            <div className="safeguard-picker" data-test="safeguard-picker">
              <label>
                <span className="muted small">Model</span>
                <select value={pick} onChange={(e) => setPick(e.target.value as WorkerModel)} data-test="safeguard-pick">
                  {SUGGEST_MODELS.map((m) => (
                    <option key={m} value={m}>
                      {modelChoiceLabel(m)}
                    </option>
                  ))}
                </select>
              </label>
              <button disabled={busy} onClick={() => void switchModel()} data-test="safeguard-switch">
                {switchButton(pick)}
              </button>
            </div>
          )}
          <div className="muted small">{SAFEGUARD_NO_RETRY}</div>
        </>
      )}
      {details.length > 0 && (
        <details className="ask-card-original" data-test="safeguard-details">
          <summary>Details</summary>
          {details.map((d) => (
            <div key={d} className="mono">
              {d}
            </div>
          ))}
        </details>
      )}
      {error && <div className="error-line">{error}</div>}
      <CardComment cardKey={`safeguard:${card.id}`} projectId={projectId} card={{ kind: 'Safety check stopped the reply', title: SAFEGUARD_TITLE }} />
    </div>
  )
}
