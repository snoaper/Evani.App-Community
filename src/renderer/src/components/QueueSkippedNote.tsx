// "Held your queued message: …": the note in the chat when Evani.App held back a
// queued message because it was already done, or you cancelled or repeated it
// since (src/main/queueCheckCore.ts). Your words stay here; Send it anyway puts
// the message back at the front of the queue exactly as you wrote it (sent at
// once if Claude isn't working). Live from the project's queue (queueStore.ts).

import { useState } from 'react'
import { useQueue } from '../queueStore'
import { api, errorText } from '../util'
import { ViewOnlyNote } from './PhoneCards'
import { onPhone } from '../onPhone'
import '../queueSkipped.css'
import { CardDismissSlot } from './CardDismissSlot'

export default function QueueSkippedNote({ projectId, skipId }: { projectId: string; skipId: string }) {
  const queue = useQueue(projectId)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const s = queue?.skipped?.find((x) => x.id === skipId)
  if (!s) return null
  const restore = async () => {
    setBusy(true)
    setError('')
    try {
      await api.restoreSkipped(projectId, skipId)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className={`queue-skipped${s.restoredAt ? ' restored' : ''}`}>
      <div className="queue-skipped-head">
        <CardDismissSlot />
        <strong>{s.restoredAt ? 'Sent anyway' : 'Held your queued message'}</strong>
        {s.restoredAt ? null : <span>: {s.reason}.</span>}
      </div>
      <div className="queue-skipped-row">
        <span className="queue-skipped-text" title={s.text}>
          “{s.text.trim()}”
        </span>
        {!s.restoredAt && (
          <button className="small" disabled={busy} onClick={() => void restore()} title="Put it back at the front of the queue, exactly as you wrote it">
            Send it anyway
          </button>
        )}
      </div>
      {onPhone() && !s.restoredAt && <ViewOnlyNote />}
      {error && <div className="queue-skipped-error">{error}</div>}
    </div>
  )
}
