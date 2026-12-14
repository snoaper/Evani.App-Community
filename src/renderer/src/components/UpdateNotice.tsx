// After a restart: a small "Evani.App is updated." notice, in plain words with no
// build codes or lists (shared/updateNotice.ts), plus at most one short line: what
// saving short notes before the restart saved. "What's in this update" stays in
// its own panel (UpdateSummaryPanel.tsx). If the update failed: the failure popup
// (ReportPopup.tsx: what went wrong, the report, and Send to Evani support).
// The same after a window update (result.live, src/main/liveUpdate.ts), which
// says nothing was paused.

import { useEffect, useState } from 'react'
import type { UpdateResult } from '../../../shared/types'
import { summaryText, type ShrinkSummary } from '../../../shared/shrink'
import { api } from '../util'
import { updateNoticeLine, updateTookLine } from '../../../shared/updateNotice'
import { offerUpdateFailure } from '../supportReportStore'

const SUCCESS_SHOWN_MS = 15_000

interface Props {
  result: UpdateResult
  shrink?: ShrinkSummary // what short notes and compacting saved before the restart
  onDismiss: () => void
}

export default function UpdateNotice({ result, shrink, onDismiss }: Props) {
  const saved = shrink ? summaryText(shrink) : ''
  // The updater adds the new version's start (until healthy) to the timings a moment after it opened: read them again once.
  const [timings, setTimings] = useState(result.timings)
  useEffect(() => {
    setTimings(result.timings)
    if (!result.timings || result.timings.complete) return
    const timer = setTimeout(() => {
      api
        .getUpdateStatus()
        .then((s) => s.lastResult?.id === result.id && s.lastResult.timings && setTimings(s.lastResult.timings))
        .catch(() => {})
    }, 5000)
    return () => clearTimeout(timer)
  }, [result.id])
  const took = updateTookLine({ timings, live: result.live })

  const dismiss = () => {
    api.dismissUpdateResult(result.id).catch(() => {})
    onDismiss()
  }

  // The success notice goes away by itself.
  useEffect(() => {
    if (result.result !== 'success') return
    const timer = setTimeout(dismiss, SUCCESS_SHOWN_MS)
    return () => clearTimeout(timer)
  }, [result.id])

  // A failure goes to the popup's queue (one popup, however many failures).
  useEffect(() => {
    if (result.result === 'success') return
    offerUpdateFailure(result, dismiss)
  }, [result.id])

  if (result.result === 'success') {
    return (
      <div className="update-notice success" data-test="update-notice">
        <div className="notice-head">
          <span data-test="update-notice-line">{updateNoticeLine(result)}</span>
          <span className="spacer" />
          <button className="icon-button small" title="Dismiss" onClick={dismiss}>
            ×
          </button>
        </div>
        {took && (
          <div className="muted small" data-test="update-took">
            {took}
          </div>
        )}
        {saved && (
          <div className="muted small" data-test="shrink-saved">
            {saved}
          </div>
        )}
      </div>
    )
  }

  // A failed update: the failure popup (ReportPopup.tsx) shows it, with Send to
  // Evani support, View report and Not now; closing it dismisses the result.
  return null
}
