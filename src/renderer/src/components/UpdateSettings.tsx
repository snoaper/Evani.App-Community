// Settings › General › Updates: whether Evani.App has changes to install, a
// "Check for updates" link, and "Update anyway" for when the check is wrong
// (the sidebar's Restart & update button only shows when something's pending).
// When something is pending, "What's in this update" (UpdateSummaryPanel), and
// what it changes: only the window means it updates without a pause (UpdateButton.tsx).

import { useState } from 'react'
import { checkForUpdates, openRestartAnyway, useUpdatePending } from '../updatePendingStore'
import { api, errorText } from '../util'
import UpdateSummaryPanel from './UpdateSummaryPanel'

export default function UpdateSettings({ onClose }: { onClose: () => void }) {
  const state = useUpdatePending()
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState('')
  const [checks, setChecks] = useState(0) // reloads the list after Check for updates

  const check = async () => {
    setChecking(true)
    setError('')
    try {
      await checkForUpdates()
      setChecks((n) => n + 1)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setChecking(false)
    }
  }

  const status = checking ? 'Checking for changes…' : !state ? 'Checking for changes…' : state.reason
  return (
    <div className="update-settings">
      <p className="muted small">
        {status}{' '}
        <button
          className="text-button"
          onClick={check}
          disabled={checking}
          title={state?.packaged ? 'Look for a new version of Evani.App now' : "Look at Evani.App's folder again for changes to install"}
        >
          Check for updates
        </button>
        {state?.download && (
          <>
            {' · '}
            <button className="text-button" title={`Download Evani.App ${state.download.version}`} onClick={() => void api.openUpdateDownload().catch((e) => setError(errorText(e)))}>
              Download {state.download.version}
            </button>
          </>
        )}
        {state && !state.pending && !state.unavailable && !state.packaged && (
          <>
            {' · '}
            <button
              className="text-button"
              title="Restart & update even though nothing new was found: Evani.App pauses work, rebuilds from its folder and reopens"
              onClick={() => {
                onClose()
                openRestartAnyway()
              }}
            >
              Update anyway
            </button>
          </>
        )}
      </p>
      {state?.pending && !state.unavailable && state.kind?.reason && (
        <p className="muted small" data-test="update-kind">
          {state.kind.reason}
        </p>
      )}
      {error && <div className="error-line">{error}</div>}
      {/* What's in this update: the same list as the Restart & update dialog. */}
      {/* (An installed copy has no folder of changes to list.) */}
      {state?.pending && !state.unavailable && !state.packaged && <UpdateSummaryPanel key={`${state.reason}:${checks}`} />}
    </div>
  )
}
