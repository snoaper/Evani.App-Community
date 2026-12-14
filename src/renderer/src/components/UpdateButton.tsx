// The sidebar's update row. It shows only when there's something to install
// (src/main/updatePending.ts), or while an update is under way:
//   - "⟳ Update (no pause needed)" when only Evani.App's window changed
//     (src/shared/updateKind.ts): one click rebuilds, checks and reloads the
//     window; chats and agents keep running (src/main/liveUpdate.ts). Its
//     progress shows here; a failure shows the usual banner with its report.
//   - "⟳ Restart & update" otherwise: the dialog, which pauses work first.
//   - While a pause runs: what Evani.App is waiting for, with Cancel.
//   - An update on hold (it failed; src/main/pause.ts): "Update on hold…", which opens
//     the dialog (try again), and "Resume work anyway".

import { useEffect, useState } from 'react'
import type { PauseState } from '../../../shared/types'
import { UPDATE_READY_TIP } from '../../../shared/updatePending'
import { LIVE_UPDATE_LABEL, LIVE_UPDATE_TIP } from '../../../shared/updateKind'
import { useUpdatePending } from '../updatePendingStore'
import { startLiveUpdate, useLiveUpdate } from '../liveUpdateStore'
import { api, errorText } from '../util'
import { waitingLabel } from './RestartDialog'

const NOTE_SHOWN_MS = 30_000 // "needs Restart & update after all" stays this long

interface Props {
  pause: PauseState
  onRestart: () => void
}

export default function UpdateButton({ pause, onRestart }: Props) {
  const updatePending = useUpdatePending()
  const live = useLiveUpdate()
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now())
  const liveRunning = live.phase === 'running'
  // A window update found it needs a restart after all: say so for a while.
  const note = live.phase === 'refused' && live.finishedAt && now - live.finishedAt < NOTE_SHOWN_MS ? live.message : ''
  useEffect(() => {
    if (live.phase !== 'refused') return
    const timer = setTimeout(() => setNow(Date.now()), NOTE_SHOWN_MS + 500)
    return () => clearTimeout(timer)
  }, [live.phase, live.finishedAt])

  // A Mac copy that can't update itself: a link to the new version's download.
  const download = pause.phase === 'none' && !updatePending?.pending ? updatePending?.download : undefined
  if (pause.phase === 'none' && !updatePending?.pending && !download && !liveRunning && !note && !error) return null

  const startLive = async () => {
    setError('')
    try {
      await startLiveUpdate()
    } catch (e) {
      setError(errorText(e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
    }
  }

  const resumeAnyway = async () => {
    setError('')
    try {
      await api.resumeHeldWork()
    } catch (e) {
      setError(errorText(e))
    }
  }

  let button
  if (pause.phase === 'held') {
    // The update failed and is on hold: work stays paused while Evani.App's orchestrator fixes it.
    button = (
      <>
        <button className="text-button waiting ellipsis stuck" data-test="update-held" title={pause.step} onClick={onRestart}>
          ⚠ {pause.step || 'Update on hold'}
        </button>
        <button className="text-button" data-test="resume-held" title="Carry on with the paused work without the update" onClick={resumeAnyway}>
          Resume work anyway
        </button>
      </>
    )
  } else if (pause.phase === 'waiting' || pause.phase === 'pausing' || pause.phase === 'stuck') {
    button = (
      <>
        <button
          className={`text-button waiting ellipsis${pause.phase === 'stuck' ? ' stuck' : ''}`}
          data-test="restart-update"
          title={pause.purpose === 'shutdown' ? 'What Evani.App is waiting for before it closes' : 'What Evani.App is waiting for before it updates'}
          onClick={onRestart}
        >
          {pause.phase === 'stuck' ? '⚠ ' : '⏳ '}
          {pause.phase === 'waiting' ? waitingLabel(pause.summary) : pause.step || 'Pausing…'}
        </button>
        <button
          className="text-button"
          title={pause.purpose === 'shutdown' ? 'Cancel closing; work carries on and held messages are sent' : 'Cancel the update; work carries on and held messages are sent'}
          onClick={() => api.cancelUpdate()}
        >
          Cancel
        </button>
      </>
    )
  } else if (liveRunning) {
    button = (
      <button className="text-button waiting ellipsis" data-test="live-update" title="Updating Evani.App's window. Agents and chats keep running; the window reloads near the end." onClick={onRestart} disabled>
        ⟳ {live.step || 'Updating the window…'}
      </button>
    )
  } else if (updatePending?.pending && updatePending.kind?.live && pause.phase === 'none') {
    button = (
      <button className="text-button ellipsis" data-test="live-update" title={`${LIVE_UPDATE_TIP} ${updatePending.kind.reason}`} onClick={startLive}>
        ⟳ {LIVE_UPDATE_LABEL}
      </button>
    )
  } else if (download) {
    button = (
      <button
        className="text-button ellipsis"
        data-test="update-download"
        title={updatePending?.reason}
        onClick={() => void api.openUpdateDownload().catch((e) => setError(errorText(e)))}
      >
        ⬇ Get Evani.App {download.version}
      </button>
    )
  } else if (updatePending?.pending || pause.phase === 'updating') {
    button = (
      <button
        className="text-button ellipsis"
        data-test="restart-update"
        title={updatePending?.kind?.reason ? `${UPDATE_READY_TIP} ${updatePending.kind.reason}` : UPDATE_READY_TIP}
        onClick={onRestart}
        disabled={pause.phase === 'updating'}
      >
        {pause.phase === 'updating' ? `⟳ ${pause.step || 'Updating…'}` : '⟳ Restart & update'}
      </button>
    )
  }

  return (
    <div className="restart-wrap">
      {button && <div className="row restart-row">{button}</div>}
      {(error || note) && (
        <div className={`restart-note small ${error ? 'error-text' : 'muted'}`} title={error || note} data-test="live-update-note">
          {error || note}
        </div>
      )}
    </div>
  )
}
