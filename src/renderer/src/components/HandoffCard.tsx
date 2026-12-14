// "Send to <project>" (src/shared/handoff.ts): the card under an orchestrator's
// reply when it thinks your message is for another project, and the button on
// notices that switches to a project ("Sent to Gauntlet ✓  Open Gauntlet").
//
// Nothing is sent until you click Send. Settings > General decides whether it
// goes straight away or waits in that project's message box (then this window
// switches there and puts your words and pictures in the box).

import { useState } from 'react'
import type { HandoffCard as Card } from '../../../shared/handoff'
import type { ImageAttachment } from '../../../shared/types'
import { api, errorText } from '../util'
import { goToProject } from '../askStore'
import CardComment from './CardComment'
import { phoneCardAct } from '../phoneCalls'
import { onPhone } from '../onPhone'
import '../ask.css'
import { CardDismissSlot } from './CardDismissSlot'

// "Wait for me to press send": switch to that project and fill its message box.
api.onHandoffDraft((projectId: string, text: string, images: ImageAttachment[]) => {
  void (async () => {
    await goToProject(projectId)
    window.dispatchEvent(new CustomEvent('vibedeck:compose', { detail: { projectId, text, images } }))
  })()
})

// In `npm run dev`, editing this file reloads the window, so the listener above is never registered twice.
import.meta.hot?.accept(() => location.reload())

export function ProjectLink({ projectId, label }: { projectId: string; label: string }) {
  return (
    <button className="text-button handoff-link" onClick={() => void goToProject(projectId)}>
      {label}
    </button>
  )
}

export default function HandoffCard({ card }: { card: Card }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const name = card.targetName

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

  const status =
    card.state === 'dismissed'
      ? 'Dismissed: nothing was sent.'
      : card.state === 'sent'
        ? card.sentAs === 'draft'
          ? `Put in ${name}'s message box ✓`
          : `Sent to ${name} ✓${card.queued ? ` It waits there until ${name}'s orchestrator is free.` : ''}`
        : ''

  return (
    <div className={`ask-card handoff-card ${card.state === 'offered' ? 'pending' : 'answered'}`}>
      <div className="ask-card-head">
        <CardDismissSlot />
        <span className="ask-card-icon">↗</span>
        <span className="ask-card-who">
          This looks like it's for <strong>{name}</strong>
        </span>
      </div>
      <div className="ask-card-summary">{card.reason}</div>
      <div className="handoff-quote" title="Your message, as it would be sent">
        {card.text.trim() ? card.text : <span className="muted">(no text)</span>}
        {card.images > 0 && <div className="bubble-note">📎 {card.images === 1 ? '1 image' : `${card.images} images`}</div>}
      </div>
      {card.state === 'offered' ? (
        // On the paired phone the same two buttons run the PC's own (card.act).
        <div className="row">
          <button className="primary" disabled={busy} onClick={() => act(() => (onPhone() ? phoneCardAct(card.sourceProjectId, { kind: 'handoff', cardId: card.id, action: 'send' }) : api.handoffSend(card.id)))}>
            Send to {name}
          </button>
          <button className="card-inline-dismiss" disabled={busy} onClick={() => act(() => (onPhone() ? phoneCardAct(card.sourceProjectId, { kind: 'handoff', cardId: card.id, action: 'dismiss' }) : api.handoffDismiss(card.id)))}>
            Dismiss
          </button>
        </div>
      ) : (
        <div className="row">
          <span className="muted small">{status}</span>
          {card.state === 'sent' && <ProjectLink projectId={card.targetProjectId} label={`Open ${name}`} />}
        </div>
      )}
      {(error || card.error) && <div className="error-line">{error || card.error}</div>}
      {!onPhone() && <CardComment
        cardKey={`handoff:${card.id}`}
        projectId={card.sourceProjectId}
        card={{ kind: 'Send to another project', title: `This looks like it's for ${name}` }}
        decline={card.state === 'offered' ? { label: 'Send and dismiss', run: () => api.handoffDismiss(card.id) } : undefined}
      />}
    </div>
  )
}
