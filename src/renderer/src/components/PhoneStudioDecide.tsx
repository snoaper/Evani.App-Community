// An App Studio review card on the paired phone: Approve, Request changes (with words) or Reject, App Studio's own
// decision (appStudioReview.ts decide, through card.act). The owner, 2026-11-17: "all card ls should ba answerable on the
// phone no card should push to open on pc". Request changes and Reject go to the orchestrator as on the PC.

import { useState } from 'react'
import type { StudioReviewCard } from '../../../shared/appStudioApps'
import { phoneAnswerError } from '../../../shared/remoteCards'
import { phoneCardAct } from '../phoneCalls'
import { errorText } from '../util'
import { ViewOnlyNote } from './PhoneCards'

export function PhoneStudioDecide({ card }: { card: StudioReviewCard }) {
  const [busy, setBusy] = useState(false)
  const [changing, setChanging] = useState(false)
  const [text, setText] = useState('')
  const [done, setDone] = useState('')
  const [error, setError] = useState('')
  const decide = (status: 'approved' | 'changes' | 'rejected') => {
    if (busy) return
    setBusy(true)
    setError('')
    phoneCardAct(card.projectId, { kind: 'studio', reviewId: card.reviewId, status, ...(status === 'changes' ? { comment: text.trim() } : {}) })
      .then(
        (r) => setDone(r?.text || (status === 'approved' ? 'Approved.' : status === 'rejected' ? 'Rejected.' : 'Sent.')),
        (e) => setError(phoneAnswerError(errorText(e)).text)
      )
      .finally(() => setBusy(false))
  }
  if (done)
    return (
      <div className="muted small" role="status" data-test="phone-studio-done">
        {done}
      </div>
    )
  return (
    <div className="phone-act phone-studio" data-test="phone-studio">
      <div className="row">
        <button type="button" className="primary" disabled={busy} onClick={() => decide('approved')} data-test="phone-studio-approve">
          Approve
        </button>
        <button type="button" disabled={busy} aria-expanded={changing} onClick={() => setChanging(!changing)} data-test="phone-studio-changes">
          Request changes
        </button>
        <button type="button" disabled={busy} onClick={() => decide('rejected')} data-test="phone-studio-reject">
          Reject
        </button>
      </div>
      {changing && (
        <form
          className="ask-card-answer ask-card-changes"
          onSubmit={(e) => {
            e.preventDefault()
            if (text.trim()) decide('changes')
          }}
        >
          <textarea rows={3} value={text} maxLength={4000} placeholder="What should change?" aria-label="What should change?" onChange={(e) => setText(e.target.value)} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy || !text.trim()}>
              Send changes
            </button>
          </div>
        </form>
      )}
      <ViewOnlyNote />
      {error && (
        <div className="error-line" role="alert">
          {error}
        </div>
      )}
    </div>
  )
}
