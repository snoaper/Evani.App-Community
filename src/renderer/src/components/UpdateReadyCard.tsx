// "Update ready" pop-up (rules: src/shared/updateReadyCard.ts) for an installed
// copy once a new version has downloaded: a clear card at the top of the window
// with Restart now and Later. Restart now opens the usual dialog (the same one
// the sidebar's Restart & update row opens), which pauses work at a safe point
// first. Later hides the card for a few hours and leaves the sidebar row.
// A Mac copy that can't update itself gets "New version available" with Download.

import { useEffect, useState } from 'react'
import { READY_SNOOZE_KEY, parseSnooze, snoozeFor, updateReadyCard, type Snooze } from '../../../shared/updateReadyCard'
import { useUpdatePending } from '../updatePendingStore'
import { api, errorText } from '../util'

interface Props {
  pausePhase: string
  dialogOpen: boolean
  noticeShown: boolean
  onRestart: () => void
}

export default function UpdateReadyCard({ pausePhase, dialogOpen, noticeShown, onRestart }: Props) {
  const pending = useUpdatePending()
  const [snoozed, setSnoozed] = useState<Snooze | null>(() => {
    try {
      return parseSnooze(localStorage.getItem(READY_SNOOZE_KEY))
    } catch {
      return null
    }
  })
  const [now, setNow] = useState(() => Date.now())
  const [error, setError] = useState('')
  const card = updateReadyCard({ pending, pausePhase, dialogOpen, noticeShown, snoozed, now })
  // When Later runs out, the card comes back by itself.
  const until = snoozed?.until ?? 0
  useEffect(() => {
    const wait = until - Date.now()
    if (wait <= 0) return
    const timer = setTimeout(() => setNow(Date.now()), Math.min(wait + 500, 2 ** 31 - 1))
    return () => clearTimeout(timer)
  }, [until])
  if (!card) return null
  const later = () => {
    const next = snoozeFor(card.version)
    try {
      localStorage.setItem(READY_SNOOZE_KEY, JSON.stringify(next))
    } catch {
      // Not remembered across restarts; it still hides for now.
    }
    setError('')
    setNow(Date.now())
    setSnoozed(next)
  }
  const act = () => {
    if (card.kind === 'ready') return onRestart()
    setError('')
    void api.openUpdateDownload().catch((e) => setError(errorText(e)))
  }
  return (
    <div className="update-notice ready update-popup" role="status" data-test="update-ready" data-kind={card.kind} title={card.tip}>
      <div className="update-popup-text">
        <strong className="update-popup-title">{card.title}</strong>
        <span className="update-popup-body">{card.text}</span>
        {error && <span className="error-text">{error}</span>}
      </div>
      <div className="update-popup-actions">
        <button className="primary small" data-test="update-ready-restart" title={card.actionTip} onClick={act}>
          {card.action}
        </button>
        <button className="text-button" data-test="update-ready-later" title={card.laterTip} onClick={later}>
          Later
        </button>
      </div>
    </div>
  )
}
